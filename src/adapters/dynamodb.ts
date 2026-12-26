import { randomUUID } from 'node:crypto';
import {
  ConditionalCheckFailedException,
  DeleteItemCommand,
  PutItemCommand,
  type AttributeValue,
  type DynamoDBClient
} from '@aws-sdk/client-dynamodb';
import {
  completeIdempotencyRecord,
  evaluateIdempotency,
  type CachedResponse,
  type IdempotencyConfig,
  type IdempotencyDecision,
  type IncomingRequest,
  type StoredIdempotencyRecord
} from '../domain/index.js';

const MAX_ACQUIRE_ATTEMPTS = 5;

type Item = Record<string, AttributeValue>;

export interface DynamoDbIdempotencyStoreOptions {
  client: Pick<DynamoDBClient, 'send'>;
  /** Table with a string partition key named `pk` and no sort key. */
  tableName: string;
  /** Source of the current time (default: the system clock). */
  now?: () => Date;
}

/** Proof that the caller holds the lock for one execution. */
export interface IdempotencyLock {
  readonly token: string;
  readonly record: StoredIdempotencyRecord;
}

export type BeginResult =
  | { decision: IdempotencyDecision & { action: 'EXECUTE_NEW' }; lock: IdempotencyLock }
  | {
      decision: IdempotencyDecision & { action: Exclude<IdempotencyDecision['action'], 'EXECUTE_NEW'> };
      lock: null;
    };

/** The lock timed out and another caller took over the key, so this response was not stored. */
export class IdempotencyLockLostError extends Error {
  constructor(idempotencyKey: string) {
    super(`The lock for idempotency key '${idempotencyKey}' is no longer held by this caller.`);
    this.name = 'IdempotencyLockLostError';
  }
}

/** Stores idempotency records in DynamoDB, using conditional writes as an atomic lock. */
export class DynamoDbIdempotencyStore {
  private readonly client: Pick<DynamoDBClient, 'send'>;
  private readonly tableName: string;
  private readonly now: () => Date;

  constructor(options: DynamoDbIdempotencyStoreOptions) {
    this.client = options.client;
    this.tableName = options.tableName;
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Evaluates a request and, when it should execute, atomically takes the lock for its key.
   * At most one concurrent caller receives a lock; run the operation only when it is non-null.
   */
  async begin(input: {
    config: IdempotencyConfig;
    incoming: IncomingRequest;
  }): Promise<BeginResult> {
    const token = randomUUID();
    let observed: Item | undefined;

    // Write first and evaluate the item that blocked the write. A separate read would cost an
    // extra round trip for every new key and could be stale by the time of the write.
    for (let attempt = 0; attempt < MAX_ACQUIRE_ATTEMPTS; attempt += 1) {
      const decision = evaluateIdempotency({
        config: input.config,
        incoming: input.incoming,
        existingRecord: observed ? fromItem(observed) : null,
        now: this.now().toISOString()
      });

      if (decision.action !== 'EXECUTE_NEW' || !decision.nextRecordState) {
        return { decision, lock: null } as BeginResult;
      }

      const record = decision.nextRecordState;
      const blocking = await this.tryAcquire(record, token, observed);
      if (blocking === 'acquired') {
        return { decision, lock: { token, record } } as BeginResult;
      }
      observed = blocking;
    }

    throw new Error(
      `Could not settle idempotency key '${input.incoming.idempotencyKey}' after ${MAX_ACQUIRE_ATTEMPTS} attempts.`
    );
  }

  /**
   * Stores the response so that later duplicates replay it.
   *
   * @throws IdempotencyLockLostError if another caller has taken over the key.
   */
  async complete(lock: IdempotencyLock, response: CachedResponse): Promise<StoredIdempotencyRecord> {
    // The clock may step backwards; that must not lose the result of a finished operation.
    const completedAt = new Date(
      Math.max(this.now().getTime(), Date.parse(lock.record.createdAt))
    ).toISOString();
    const record = completeIdempotencyRecord({
      record: lock.record,
      response: JSON.parse(JSON.stringify(response)) as CachedResponse,
      completedAt
    });

    try {
      await this.client.send(
        new PutItemCommand({
          TableName: this.tableName,
          Item: toItem(record, lock.token),
          ConditionExpression: 'lockToken = :token',
          ExpressionAttributeValues: { ':token': { S: lock.token } }
        })
      );
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) {
        throw new IdempotencyLockLostError(record.idempotencyKey);
      }
      throw error;
    }
    return record;
  }

  /**
   * Gives up the lock so that a retry can execute immediately. Call it only when the operation
   * had no effect. Returns false if the lock was no longer held.
   */
  async release(lock: IdempotencyLock): Promise<boolean> {
    try {
      await this.client.send(
        new DeleteItemCommand({
          TableName: this.tableName,
          Key: { pk: { S: partitionKey(lock.record.idempotencyKey) } },
          ConditionExpression: 'lockToken = :token AND #status = :inFlight',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: { ':token': { S: lock.token }, ':inFlight': { S: 'IN_FLIGHT' } }
        })
      );
      return true;
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) {
        return false;
      }
      throw error;
    }
  }

  /** Returns 'acquired', or the item that blocked the write (undefined if it has since gone). */
  private async tryAcquire(
    record: StoredIdempotencyRecord,
    token: string,
    observed: Item | undefined
  ): Promise<'acquired' | Item | undefined> {
    // Checking the status as well as the token keeps a reclaim from overwriting a response
    // that the previous holder stored after we observed its stale lock.
    const condition = observed
      ? {
          ConditionExpression: 'lockToken = :observedToken AND #status = :observedStatus',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: {
            ':observedToken': { S: readString(observed, 'lockToken') },
            ':observedStatus': { S: readString(observed, 'status') }
          }
        }
      : { ConditionExpression: 'attribute_not_exists(pk)' };

    try {
      await this.client.send(
        new PutItemCommand({
          TableName: this.tableName,
          Item: toItem(record, token),
          ...condition,
          ReturnValuesOnConditionCheckFailure: 'ALL_OLD'
        })
      );
      return 'acquired';
    } catch (error) {
      if (!(error instanceof ConditionalCheckFailedException)) {
        throw error;
      }
      // The SDK retries when a reply is lost, so our own earlier write can block the retry.
      return error.Item?.lockToken?.S === token ? 'acquired' : error.Item;
    }
  }
}

function partitionKey(idempotencyKey: string): string {
  return `idempotency#${idempotencyKey}`;
}

function toItem(record: StoredIdempotencyRecord, token: string): Item {
  const item: Item = {
    pk: { S: partitionKey(record.idempotencyKey) },
    idempotencyKey: { S: record.idempotencyKey },
    requestHash: { S: record.requestHash },
    status: { S: record.status },
    createdAt: { S: record.createdAt },
    expiresAt: { S: record.expiresAt },
    // DynamoDB TTL needs epoch seconds. Round up so an item is never removed early.
    ttl: { N: String(Math.ceil(Date.parse(record.expiresAt) / 1000)) },
    lockToken: { S: token }
  };
  if (record.lockedUntil !== undefined) item.lockedUntil = { S: record.lockedUntil };
  if (record.completedAt !== undefined) item.completedAt = { S: record.completedAt };
  if (record.response !== undefined) item.response = { S: JSON.stringify(record.response) };
  return item;
}

function readString(item: Item, name: string): string {
  const value = item[name]?.S;
  if (value === undefined) {
    throw new Error(`Idempotency item '${item.pk?.S}' has no string attribute '${name}'.`);
  }
  return value;
}

function fromItem(item: Item): StoredIdempotencyRecord {
  const status = readString(item, 'status');
  if (status !== 'IN_FLIGHT' && status !== 'COMPLETED') {
    throw new Error(`Idempotency item '${item.pk?.S}' has unknown status '${status}'.`);
  }
  const record: StoredIdempotencyRecord = {
    idempotencyKey: readString(item, 'idempotencyKey'),
    requestHash: readString(item, 'requestHash'),
    status,
    createdAt: readString(item, 'createdAt'),
    expiresAt: readString(item, 'expiresAt')
  };
  if (item.lockedUntil?.S !== undefined) record.lockedUntil = item.lockedUntil.S;
  if (item.completedAt?.S !== undefined) record.completedAt = item.completedAt.S;
  if (item.response?.S !== undefined) {
    record.response = JSON.parse(item.response.S) as CachedResponse;
  }
  return record;
}
