import {
  CreateTableCommand,
  DynamoDBClient,
  GetItemCommand,
  waitUntilTableExists
} from '@aws-sdk/client-dynamodb';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  DynamoDbIdempotencyStore,
  IdempotencyLockLostError,
  type BeginResult,
  type IdempotencyLock
} from '../../src/adapters/dynamodb.js';
import type { IncomingRequest } from '../../src/domain/index.js';

const endpoint = process.env.DYNAMODB_ENDPOINT;
if (!endpoint) {
  throw new Error('Set DYNAMODB_ENDPOINT, or run npm run test:dynamodb.');
}

const client = new DynamoDBClient({
  endpoint,
  region: 'us-east-1',
  credentials: { accessKeyId: 'local', secretAccessKey: 'local' }
});
const tableName = `idempotency-${randomUUID()}`;
const config = { ttlSeconds: 60, inFlightLockTimeoutSeconds: 5 };
const T0 = Date.parse('2026-01-01T00:00:00.000Z');

let time = T0;
let key = '';
const now = (): Date => new Date(time);
const store = new DynamoDbIdempotencyStore({ client, tableName, now });

const incoming = (body: unknown = { amount: 1 }): IncomingRequest => ({
  idempotencyKey: key,
  method: 'POST',
  path: '/charges',
  body,
  receivedAt: now().toISOString()
});
const begin = (body?: unknown, target = store): Promise<BeginResult> =>
  target.begin({ config, incoming: incoming(body) });

async function acquire(): Promise<IdempotencyLock> {
  const { lock } = await begin();
  if (!lock) throw new Error('Expected to acquire the lock.');
  return lock;
}

type Send = (command: unknown) => Promise<unknown>;
const realSend: Send = (command) => client.send(command as never);
const storeWith = (send: Send): DynamoDbIdempotencyStore =>
  new DynamoDbIdempotencyStore({ client: { send } as never, tableName, now });

beforeAll(async () => {
  await client.send(
    new CreateTableCommand({
      TableName: tableName,
      AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
      KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
      BillingMode: 'PAY_PER_REQUEST'
    })
  );
  await waitUntilTableExists({ client, minDelay: 1, maxDelay: 1, maxWaitTime: 20 }, { TableName: tableName });
});

beforeEach(() => {
  time = T0;
  key = randomUUID();
});

afterAll(() => client.destroy());

describe('DynamoDbIdempotencyStore', () => {
  it('lets exactly one of 50 concurrent duplicates execute', async () => {
    const results = await Promise.all(Array.from({ length: 50 }, () => begin()));
    expect(results.filter((r) => r.lock !== null)).toHaveLength(1);
    expect(results.filter((r) => r.decision.action === 'REJECT_IN_FLIGHT')).toHaveLength(49);
  });

  it.each([
    ['a stale lock', 5_000, 'STALE_LOCK_RECLAIMED'],
    ['an expired key', 60_000, 'EXPIRED_KEY_RECLAIMED']
  ])('lets exactly one of 50 concurrent callers reclaim %s', async (_name, elapsed, reason) => {
    await acquire();
    time += elapsed;
    const results = await Promise.all(Array.from({ length: 50 }, () => begin()));
    const winners = results.filter((r) => r.lock !== null);
    expect(winners.map((r) => r.decision.reasonCode)).toEqual([reason]);
  });

  it('replays the stored response, with JSON semantics', async () => {
    const at = new Date(T0);
    await store.complete(await acquire(), {
      statusCode: 201,
      headers: { location: '/charges/1' },
      body: { at, note: '', tags: [], missing: undefined }
    });
    const { decision, lock } = await begin();
    expect(lock).toBeNull();
    expect(decision.action).toBe('REPLAY_CACHED_RESPONSE');
    expect(decision.replayedResponse).toEqual({
      statusCode: 201,
      headers: { location: '/charges/1' },
      body: { at: at.toISOString(), note: '', tags: [] }
    });
  });

  it('rejects a reused key with a different body', async () => {
    await acquire();
    expect((await begin({ amount: 2 })).decision.action).toBe('REJECT_PAYLOAD_MISMATCH');
  });

  it('does not write anything for an invalid key', async () => {
    key = '';
    const neverSend = storeWith(() => Promise.reject(new Error('unexpected request')));
    expect((await begin(undefined, neverSend)).decision.reasonCode).toBe('EMPTY_KEY');
  });

  it('stops a caller that lost its lock from overwriting the new holder', async () => {
    const stale = await acquire();
    time += 5_000;
    const current = await acquire();

    await expect(store.complete(stale, { statusCode: 200, body: 'stale' })).rejects.toThrow(
      IdempotencyLockLostError
    );
    expect(await store.release(stale)).toBe(false);

    await store.complete(current, { statusCode: 200, body: 'current' });
    expect((await begin()).decision.replayedResponse?.body).toBe('current');
  });

  it('replays instead of reclaiming when the holder finishes during the reclaim', async () => {
    const slow = await acquire();
    time += 5_000;
    let writes = 0;
    const racing = storeWith(async (command) => {
      writes += 1;
      if (writes === 2) await store.complete(slow, { statusCode: 200, body: 'late' });
      return realSend(command);
    });
    const { decision, lock } = await begin(undefined, racing);
    expect(lock).toBeNull();
    expect(decision.replayedResponse?.body).toBe('late');
  });

  it('keeps ownership when the SDK repeats a write whose reply was lost', async () => {
    const repeating = storeWith(async (command) => {
      await realSend(command);
      return realSend(command);
    });
    const { lock } = await begin(undefined, repeating);
    expect(lock).not.toBeNull();
    await repeating.complete(lock!, { statusCode: 200, body: 'ok' });
    expect((await begin()).decision.replayedResponse?.body).toBe('ok');
  });

  it('lets a retry execute at once after release, but never discards a stored response', async () => {
    expect(await store.release(await acquire())).toBe(true);
    const lock = await acquire();
    await store.complete(lock, { statusCode: 200, body: 'ok' });
    expect(await store.release(lock)).toBe(false);
    expect((await begin()).decision.action).toBe('REPLAY_CACHED_RESPONSE');
  });

  it('stores the response even if the clock moved backwards', async () => {
    const lock = await acquire();
    time -= 1_000;
    const record = await store.complete(lock, { statusCode: 200, body: 'ok' });
    expect(record.completedAt).toBe(lock.record.createdAt);
  });

  it('writes the expiry as epoch seconds for DynamoDB TTL', async () => {
    await acquire();
    const { Item } = await client.send(
      new GetItemCommand({ TableName: tableName, Key: { pk: { S: `idempotency#${key}` } } })
    );
    expect(Item?.ttl).toEqual({ N: String(T0 / 1000 + 60) });
  });
});
