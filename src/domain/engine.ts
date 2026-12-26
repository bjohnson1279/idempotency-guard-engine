import { computeDecisionId, computeRequestHash } from './canonical.js';
import {
  DomainValidationError,
  type AuditEntry,
  type CachedResponse,
  type CompleteIdempotencyRecordInput,
  type EvaluateIdempotencyInput,
  type IdempotencyConfig,
  type IdempotencyDecision,
  type ResolvedIdempotencyConfig,
  type StoredIdempotencyRecord
} from './types.js';

export const DEFAULT_MAX_KEY_LENGTH = 255;
export const DEFAULT_HASH_ALGORITHM = 'sha256' as const;
export const DEFAULT_ALLOW_EMPTY_KEY = false;

function parseIsoTimestampMs(value: string, fieldName: string): number {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new DomainValidationError(
      'INVALID_TIMESTAMP',
      `Field '${fieldName}' must be a valid ISO-8601 timestamp.`
    );
  }
  return ms;
}

function addSecondsIso(baseMs: number, seconds: number): string {
  return new Date(baseMs + seconds * 1000).toISOString();
}

function cloneJsonValue<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => cloneJsonValue(item)) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = cloneJsonValue(v);
  }
  return out as T;
}

function cloneCachedResponse(response: CachedResponse): CachedResponse {
  const cloned: CachedResponse = {
    statusCode: response.statusCode,
    body: cloneJsonValue(response.body)
  };
  if (response.headers !== undefined) {
    cloned.headers = { ...response.headers };
  }
  return cloned;
}

export function resolveIdempotencyConfig(config: IdempotencyConfig): ResolvedIdempotencyConfig {
  const maxKeyLength = config.maxKeyLength ?? DEFAULT_MAX_KEY_LENGTH;
  const hashAlgorithm = config.hashAlgorithm ?? DEFAULT_HASH_ALGORITHM;
  const allowEmptyKey = config.allowEmptyKey ?? DEFAULT_ALLOW_EMPTY_KEY;

  if (!Number.isFinite(config.ttlSeconds) || config.ttlSeconds <= 0) {
    throw new DomainValidationError('INVALID_CONFIG', 'config.ttlSeconds must be a positive number.');
  }
  if (!Number.isFinite(config.inFlightLockTimeoutSeconds) || config.inFlightLockTimeoutSeconds <= 0) {
    throw new DomainValidationError(
      'INVALID_CONFIG',
      'config.inFlightLockTimeoutSeconds must be a positive number.'
    );
  }
  if (!Number.isInteger(maxKeyLength) || maxKeyLength <= 0) {
    throw new DomainValidationError(
      'INVALID_CONFIG',
      'config.maxKeyLength must be a positive integer.'
    );
  }

  return {
    ttlSeconds: config.ttlSeconds,
    inFlightLockTimeoutSeconds: config.inFlightLockTimeoutSeconds,
    maxKeyLength,
    hashAlgorithm,
    allowEmptyKey
  };
}

function validateExistingRecord(record: StoredIdempotencyRecord): {
  createdAtMs: number;
  expiresAtMs: number;
  lockedUntilMs?: number;
} {
  const createdAtMs = parseIsoTimestampMs(record.createdAt, 'existingRecord.createdAt');
  const expiresAtMs = parseIsoTimestampMs(record.expiresAt, 'existingRecord.expiresAt');

  if (expiresAtMs < createdAtMs) {
    throw new DomainValidationError(
      'INVALID_RECORD_WINDOW',
      'existingRecord.expiresAt cannot be earlier than existingRecord.createdAt.'
    );
  }

  let lockedUntilMs: number | undefined;
  if (record.lockedUntil !== undefined) {
    lockedUntilMs = parseIsoTimestampMs(record.lockedUntil, 'existingRecord.lockedUntil');
    if (lockedUntilMs < createdAtMs) {
      throw new DomainValidationError(
        'INVALID_LOCK_WINDOW',
        'existingRecord.lockedUntil cannot be earlier than existingRecord.createdAt.'
      );
    }
  }

  return { createdAtMs, expiresAtMs, lockedUntilMs };
}

function createNextInFlightRecord(
  idempotencyKey: string,
  requestHash: string,
  nowMs: number,
  config: ResolvedIdempotencyConfig
): StoredIdempotencyRecord {
  return {
    idempotencyKey,
    requestHash,
    status: 'IN_FLIGHT',
    createdAt: new Date(nowMs).toISOString(),
    expiresAt: addSecondsIso(nowMs, config.ttlSeconds),
    lockedUntil: addSecondsIso(nowMs, config.inFlightLockTimeoutSeconds)
  };
}

/**
 * Pure, deterministic evaluator for HTTP/event idempotency keys,
 * payload fingerprinting, in-flight lock detection, and replay gating.
 */
export function evaluateIdempotency(input: EvaluateIdempotencyInput): IdempotencyDecision {
  const resolvedConfig = resolveIdempotencyConfig(input.config);
  const nowMs = parseIsoTimestampMs(input.now, 'now');
  parseIsoTimestampMs(input.incoming.receivedAt, 'incoming.receivedAt');

  const nowIso = new Date(nowMs).toISOString();
  const auditTrail: AuditEntry[] = [];

  const requestHash = computeRequestHash(input.incoming, resolvedConfig.hashAlgorithm);
  const decisionId = computeDecisionId(
    {
      config: resolvedConfig,
      incoming: input.incoming,
      existingRecord: input.existingRecord ?? null,
      now: nowIso
    },
    resolvedConfig.hashAlgorithm
  );

  auditTrail.push({
    step: 'REQUEST_FINGERPRINT',
    outcome: 'COMPUTED',
    detail: `Computed ${resolvedConfig.hashAlgorithm} request hash ${requestHash}.`,
    timestamp: nowIso
  });

  // 1. Validate idempotency key
  const key = input.incoming.idempotencyKey;
  if (!resolvedConfig.allowEmptyKey && key.trim().length === 0) {
    auditTrail.push({
      step: 'KEY_VALIDATION',
      outcome: 'REJECTED',
      detail: 'Idempotency key is empty or whitespace-only and allowEmptyKey is false.',
      timestamp: nowIso
    });
    return {
      decisionId,
      action: 'REJECT_INVALID_KEY',
      httpStatus: 400,
      requestHash,
      reasonCode: 'EMPTY_KEY',
      auditTrail
    };
  }

  if (key.length > resolvedConfig.maxKeyLength) {
    auditTrail.push({
      step: 'KEY_VALIDATION',
      outcome: 'REJECTED',
      detail: `Idempotency key length ${key.length} exceeds maxKeyLength ${resolvedConfig.maxKeyLength}.`,
      timestamp: nowIso
    });
    return {
      decisionId,
      action: 'REJECT_INVALID_KEY',
      httpStatus: 400,
      requestHash,
      reasonCode: 'KEY_TOO_LONG',
      auditTrail
    };
  }

  auditTrail.push({
    step: 'KEY_VALIDATION',
    outcome: 'PASSED',
    detail: `Accepted idempotency key of length ${key.length}.`,
    timestamp: nowIso
  });

  // 2. Check for existing record
  const existing = input.existingRecord ?? null;
  if (!existing) {
    const nextRecordState = createNextInFlightRecord(key, requestHash, nowMs, resolvedConfig);
    auditTrail.push({
      step: 'RECORD_LOOKUP',
      outcome: 'MISS',
      detail: 'No existing idempotency record found; acquiring new IN_FLIGHT lock.',
      timestamp: nowIso
    });
    return {
      decisionId,
      action: 'EXECUTE_NEW',
      httpStatus: 202,
      requestHash,
      nextRecordState,
      reasonCode: 'NEW_KEY',
      auditTrail
    };
  }

  const { createdAtMs, expiresAtMs, lockedUntilMs } = validateExistingRecord(existing);
  auditTrail.push({
    step: 'RECORD_LOOKUP',
    outcome: 'HIT',
    detail: `Found existing ${existing.status} record created at ${existing.createdAt}.`,
    timestamp: nowIso
  });

  // 3. Check TTL expiry before payload comparison so expired keys can be reclaimed with new payloads
  if (nowMs >= expiresAtMs) {
    const nextRecordState = createNextInFlightRecord(key, requestHash, nowMs, resolvedConfig);
    auditTrail.push({
      step: 'TTL_CHECK',
      outcome: 'EXPIRED',
      detail: `Existing record expired at ${existing.expiresAt}; reclaiming key for new execution.`,
      timestamp: nowIso
    });
    return {
      decisionId,
      action: 'EXECUTE_NEW',
      httpStatus: 202,
      requestHash,
      nextRecordState,
      reasonCode: 'EXPIRED_KEY_RECLAIMED',
      auditTrail
    };
  }

  auditTrail.push({
    step: 'TTL_CHECK',
    outcome: 'ACTIVE',
    detail: `Existing record is active until ${existing.expiresAt}.`,
    timestamp: nowIso
  });

  // 4. Verify request payload fingerprint matches existing record
  if (existing.requestHash !== requestHash) {
    auditTrail.push({
      step: 'PAYLOAD_HASH_CHECK',
      outcome: 'MISMATCH',
      detail: `Incoming request hash ${requestHash} conflicts with stored hash ${existing.requestHash}.`,
      timestamp: nowIso
    });
    return {
      decisionId,
      action: 'REJECT_PAYLOAD_MISMATCH',
      httpStatus: 422,
      requestHash,
      reasonCode: 'PAYLOAD_HASH_CONFLICT',
      auditTrail
    };
  }

  auditTrail.push({
    step: 'PAYLOAD_HASH_CHECK',
    outcome: 'MATCHED',
    detail: 'Incoming request hash matches stored record.',
    timestamp: nowIso
  });

  // 5. Evaluate IN_FLIGHT lock state
  if (existing.status === 'IN_FLIGHT') {
    const effectiveLockedUntilMs =
      lockedUntilMs ?? createdAtMs + resolvedConfig.inFlightLockTimeoutSeconds * 1000;

    if (nowMs < effectiveLockedUntilMs) {
      const retryAfterSeconds = Math.max(1, Math.ceil((effectiveLockedUntilMs - nowMs) / 1000));
      auditTrail.push({
        step: 'LOCK_CHECK',
        outcome: 'LOCKED',
        detail: `Record is IN_FLIGHT until ${new Date(effectiveLockedUntilMs).toISOString()}; retry after ${retryAfterSeconds}s.`,
        timestamp: nowIso
      });
      return {
        decisionId,
        action: 'REJECT_IN_FLIGHT',
        httpStatus: 409,
        requestHash,
        retryAfterSeconds,
        reasonCode: 'CONCURRENT_IN_FLIGHT',
        auditTrail
      };
    }

    const nextRecordState = createNextInFlightRecord(key, requestHash, nowMs, resolvedConfig);
    auditTrail.push({
      step: 'LOCK_CHECK',
      outcome: 'STALE_RECLAIMED',
      detail: `In-flight lock expired at ${new Date(effectiveLockedUntilMs).toISOString()}; reclaiming stale lock.`,
      timestamp: nowIso
    });
    return {
      decisionId,
      action: 'EXECUTE_NEW',
      httpStatus: 202,
      requestHash,
      nextRecordState,
      reasonCode: 'STALE_LOCK_RECLAIMED',
      auditTrail
    };
  }

  // 6. Existing active COMPLETED record with matching hash -> replay cached response
  auditTrail.push({
    step: 'REPLAY_GATE',
    outcome: 'REPLAY',
    detail: 'Returning cached response from active COMPLETED record.',
    timestamp: nowIso
  });

  const decision: IdempotencyDecision = {
    decisionId,
    action: 'REPLAY_CACHED_RESPONSE',
    httpStatus: 200,
    requestHash,
    reasonCode: 'CACHED_HIT',
    auditTrail
  };

  if (existing.response !== undefined) {
    decision.replayedResponse = cloneCachedResponse(existing.response);
  }

  return decision;
}

/**
 * Pure helper that transitions an idempotency record to COMPLETED with a cloned cached response.
 */
export function completeIdempotencyRecord(
  input: CompleteIdempotencyRecordInput
): StoredIdempotencyRecord {
  const createdAtMs = parseIsoTimestampMs(input.record.createdAt, 'record.createdAt');
  parseIsoTimestampMs(input.record.expiresAt, 'record.expiresAt');
  const completedAtMs = parseIsoTimestampMs(input.completedAt, 'completedAt');

  if (completedAtMs < createdAtMs) {
    throw new DomainValidationError(
      'INVALID_COMPLETION_TIME',
      'completedAt cannot be earlier than record.createdAt.'
    );
  }

  return {
    idempotencyKey: input.record.idempotencyKey,
    requestHash: input.record.requestHash,
    status: 'COMPLETED',
    createdAt: input.record.createdAt,
    expiresAt: input.record.expiresAt,
    completedAt: new Date(completedAtMs).toISOString(),
    response: cloneCachedResponse(input.response)
  };
}
