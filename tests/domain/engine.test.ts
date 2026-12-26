import { describe, expect, it } from 'vitest';
import {
  canonicalJson,
  completeIdempotencyRecord,
  computeRequestHash,
  DomainValidationError,
  evaluateIdempotency,
  type IdempotencyConfig,
  type IncomingRequest,
  type StoredIdempotencyRecord
} from '../../src/domain/index.js';

const BASE_CONFIG: IdempotencyConfig = {
  ttlSeconds: 86_400,
  inFlightLockTimeoutSeconds: 30,
  maxKeyLength: 255,
  hashAlgorithm: 'sha256',
  allowEmptyKey: false
};

const T0 = '2026-07-01T12:00:00.000Z';

function makeIncoming(overrides: Partial<IncomingRequest> = {}): IncomingRequest {
  return {
    idempotencyKey: 'idem-order-12345',
    method: 'POST',
    path: '/v1/payments/charge',
    body: { amountCents: 4999, currency: 'USD', customerId: 'cus_01' },
    receivedAt: T0,
    ...overrides
  };
}

describe('idempotency-guard-engine domain evaluator', () => {
  it('1. New key (EXECUTE_NEW): generates deterministic requestHash, sets IN_FLIGHT, expiresAt, and lockedUntil', () => {
    const incoming = makeIncoming();
    const decision = evaluateIdempotency({
      config: BASE_CONFIG,
      incoming,
      now: T0
    });

    expect(decision.action).toBe('EXECUTE_NEW');
    expect(decision.httpStatus).toBe(202);
    expect(decision.reasonCode).toBe('NEW_KEY');
    expect(decision.requestHash).toMatch(/^[a-f0-9]{64}$/);
    expect(decision.decisionId).toMatch(/^[a-f0-9]{64}$/);
    expect(decision.retryAfterSeconds).toBeUndefined();
    expect(decision.replayedResponse).toBeUndefined();
    expect(decision.nextRecordState).toEqual({
      idempotencyKey: incoming.idempotencyKey,
      requestHash: decision.requestHash,
      status: 'IN_FLIGHT',
      createdAt: T0,
      expiresAt: '2026-07-02T12:00:00.000Z',
      lockedUntil: '2026-07-01T12:00:30.000Z'
    });
    expect(decision.auditTrail.length).toBeGreaterThanOrEqual(3);
  });

  it('2. Canonical key ordering: { a: 1, b: 2 } and { b: 2, a: 1 } produce identical requestHash and replay cached response', () => {
    const firstIncoming = makeIncoming({
      body: { a: 1, b: 2, nested: { z: true, m: [3, { y: 'yes', x: 'no' }], n: null } }
    });
    const reorderedIncoming = makeIncoming({
      body: { nested: { n: null, m: [3, { x: 'no', y: 'yes' }], z: true }, b: 2, a: 1 }
    });

    const hashA = computeRequestHash(firstIncoming);
    const hashB = computeRequestHash(reorderedIncoming);
    expect(hashA).toBe(hashB);
    expect(canonicalJson({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');

    const initialDecision = evaluateIdempotency({
      config: BASE_CONFIG,
      incoming: firstIncoming,
      now: T0
    });
    expect(initialDecision.nextRecordState).toBeDefined();

    const completedRecord = completeIdempotencyRecord({
      record: initialDecision.nextRecordState!,
      response: {
        statusCode: 201,
        body: { chargeId: 'ch_999', status: 'succeeded' },
        headers: { 'x-request-id': 'req-1' }
      },
      completedAt: '2026-07-01T12:00:02.000Z'
    });

    expect(completedRecord.status).toBe('COMPLETED');
    expect(completedRecord.lockedUntil).toBeUndefined();
    expect(completedRecord.completedAt).toBe('2026-07-01T12:00:02.000Z');

    const replayDecision = evaluateIdempotency({
      config: BASE_CONFIG,
      incoming: reorderedIncoming,
      existingRecord: completedRecord,
      now: '2026-07-01T12:05:00.000Z'
    });

    expect(replayDecision.action).toBe('REPLAY_CACHED_RESPONSE');
    expect(replayDecision.httpStatus).toBe(200);
    expect(replayDecision.reasonCode).toBe('CACHED_HIT');
    expect(replayDecision.requestHash).toBe(hashA);
    expect(replayDecision.replayedResponse).toEqual({
      statusCode: 201,
      body: { chargeId: 'ch_999', status: 'succeeded' },
      headers: { 'x-request-id': 'req-1' }
    });
    expect(replayDecision.nextRecordState).toBeUndefined();
  });

  it('3. Payload mismatch (422): reusing an active key with changed body or method returns REJECT_PAYLOAD_MISMATCH', () => {
    const original = makeIncoming();
    const first = evaluateIdempotency({ config: BASE_CONFIG, incoming: original, now: T0 });
    const inFlightRecord = first.nextRecordState!;
    const completedRecord = completeIdempotencyRecord({
      record: inFlightRecord,
      response: { statusCode: 201, body: { ok: true } },
      completedAt: '2026-07-01T12:00:01.000Z'
    });

    // Changed body against COMPLETED record
    const bodyMismatchCompleted = evaluateIdempotency({
      config: BASE_CONFIG,
      incoming: makeIncoming({
        body: { amountCents: 9999, currency: 'USD', customerId: 'cus_01' }
      }),
      existingRecord: completedRecord,
      now: '2026-07-01T12:01:00.000Z'
    });
    expect(bodyMismatchCompleted.action).toBe('REJECT_PAYLOAD_MISMATCH');
    expect(bodyMismatchCompleted.httpStatus).toBe(422);
    expect(bodyMismatchCompleted.reasonCode).toBe('PAYLOAD_HASH_CONFLICT');
    expect(bodyMismatchCompleted.nextRecordState).toBeUndefined();
    expect(bodyMismatchCompleted.replayedResponse).toBeUndefined();

    // Changed HTTP method against IN_FLIGHT record
    const methodMismatchInFlight = evaluateIdempotency({
      config: BASE_CONFIG,
      incoming: makeIncoming({ method: 'PUT' }),
      existingRecord: inFlightRecord,
      now: '2026-07-01T12:00:05.000Z'
    });
    expect(methodMismatchInFlight.action).toBe('REJECT_PAYLOAD_MISMATCH');
    expect(methodMismatchInFlight.httpStatus).toBe(422);
    expect(methodMismatchInFlight.reasonCode).toBe('PAYLOAD_HASH_CONFLICT');
  });

  it('4. Concurrent in-flight (409): matching hash while IN_FLIGHT before lockedUntil returns REJECT_IN_FLIGHT with accurate retryAfterSeconds', () => {
    const incoming = makeIncoming();
    const first = evaluateIdempotency({ config: BASE_CONFIG, incoming, now: T0 });
    const inFlightRecord = first.nextRecordState!;

    // 11.4 seconds after T0 -> 18.6 seconds remaining -> ceil(18.6) = 19s
    const concurrentDecision = evaluateIdempotency({
      config: BASE_CONFIG,
      incoming,
      existingRecord: inFlightRecord,
      now: '2026-07-01T12:00:11.400Z'
    });

    expect(concurrentDecision.action).toBe('REJECT_IN_FLIGHT');
    expect(concurrentDecision.httpStatus).toBe(409);
    expect(concurrentDecision.reasonCode).toBe('CONCURRENT_IN_FLIGHT');
    expect(concurrentDecision.retryAfterSeconds).toBe(19);
    expect(concurrentDecision.nextRecordState).toBeUndefined();

    // 29.9 seconds after T0 -> 0.1s remaining -> minimum 1s
    const nearExpiryLock = evaluateIdempotency({
      config: BASE_CONFIG,
      incoming,
      existingRecord: inFlightRecord,
      now: '2026-07-01T12:00:29.900Z'
    });
    expect(nearExpiryLock.action).toBe('REJECT_IN_FLIGHT');
    expect(nearExpiryLock.retryAfterSeconds).toBe(1);
  });

  it('5. Stale lock reclaim: matching hash while IN_FLIGHT at/after lockedUntil reclaims with STALE_LOCK_RECLAIMED', () => {
    const incoming = makeIncoming();
    const first = evaluateIdempotency({ config: BASE_CONFIG, incoming, now: T0 });
    const inFlightRecord = first.nextRecordState!;

    // Exact boundary: now === lockedUntil
    const atBoundary = evaluateIdempotency({
      config: BASE_CONFIG,
      incoming,
      existingRecord: inFlightRecord,
      now: '2026-07-01T12:00:30.000Z'
    });

    expect(atBoundary.action).toBe('EXECUTE_NEW');
    expect(atBoundary.httpStatus).toBe(202);
    expect(atBoundary.reasonCode).toBe('STALE_LOCK_RECLAIMED');
    expect(atBoundary.nextRecordState).toEqual({
      idempotencyKey: incoming.idempotencyKey,
      requestHash: first.requestHash,
      status: 'IN_FLIGHT',
      createdAt: '2026-07-01T12:00:30.000Z',
      expiresAt: '2026-07-02T12:00:30.000Z',
      lockedUntil: '2026-07-01T12:01:00.000Z'
    });

    // After lockedUntil
    const afterBoundary = evaluateIdempotency({
      config: BASE_CONFIG,
      incoming,
      existingRecord: inFlightRecord,
      now: '2026-07-01T12:02:00.000Z'
    });
    expect(afterBoundary.action).toBe('EXECUTE_NEW');
    expect(afterBoundary.reasonCode).toBe('STALE_LOCK_RECLAIMED');
  });

  it('6. Expired TTL reclaim: completed record past expiresAt allows EXECUTE_NEW with EXPIRED_KEY_RECLAIMED even when payload differs', () => {
    const original = makeIncoming();
    const first = evaluateIdempotency({ config: BASE_CONFIG, incoming: original, now: T0 });
    const completedRecord = completeIdempotencyRecord({
      record: first.nextRecordState!,
      response: { statusCode: 200, body: { old: true } },
      completedAt: '2026-07-01T12:00:05.000Z'
    });

    const newPayloadAfterExpiry = makeIncoming({
      body: { amountCents: 12345, currency: 'EUR', customerId: 'cus_99' },
      receivedAt: '2026-07-02T12:00:00.000Z'
    });

    const decision = evaluateIdempotency({
      config: BASE_CONFIG,
      incoming: newPayloadAfterExpiry,
      existingRecord: completedRecord,
      now: '2026-07-02T12:00:00.000Z'
    });

    expect(decision.action).toBe('EXECUTE_NEW');
    expect(decision.httpStatus).toBe(202);
    expect(decision.reasonCode).toBe('EXPIRED_KEY_RECLAIMED');
    expect(decision.requestHash).not.toBe(completedRecord.requestHash);
    expect(decision.nextRecordState?.status).toBe('IN_FLIGHT');
    expect(decision.nextRecordState?.requestHash).toBe(decision.requestHash);
  });

  it('7. Invalid keys: empty key and key exceeding maxKeyLength return REJECT_INVALID_KEY (400)', () => {
    const emptyKeyDecision = evaluateIdempotency({
      config: BASE_CONFIG,
      incoming: makeIncoming({ idempotencyKey: '' }),
      now: T0
    });
    expect(emptyKeyDecision.action).toBe('REJECT_INVALID_KEY');
    expect(emptyKeyDecision.httpStatus).toBe(400);
    expect(emptyKeyDecision.reasonCode).toBe('EMPTY_KEY');
    expect(emptyKeyDecision.nextRecordState).toBeUndefined();

    const blankKeyDecision = evaluateIdempotency({
      config: BASE_CONFIG,
      incoming: makeIncoming({ idempotencyKey: '   ' }),
      now: T0
    });
    expect(blankKeyDecision.action).toBe('REJECT_INVALID_KEY');
    expect(blankKeyDecision.reasonCode).toBe('EMPTY_KEY');

    const oversizedKeyDecision = evaluateIdempotency({
      config: { ...BASE_CONFIG, maxKeyLength: 16 },
      incoming: makeIncoming({ idempotencyKey: 'k'.repeat(17) }),
      now: T0
    });
    expect(oversizedKeyDecision.action).toBe('REJECT_INVALID_KEY');
    expect(oversizedKeyDecision.httpStatus).toBe(400);
    expect(oversizedKeyDecision.reasonCode).toBe('KEY_TOO_LONG');

    // allowEmptyKey: true permits empty keys
    const allowedEmptyDecision = evaluateIdempotency({
      config: { ...BASE_CONFIG, allowEmptyKey: true },
      incoming: makeIncoming({ idempotencyKey: '' }),
      now: T0
    });
    expect(allowedEmptyDecision.action).toBe('EXECUTE_NEW');
    expect(allowedEmptyDecision.reasonCode).toBe('NEW_KEY');
  });

  it('8. Idempotency of evaluation: calling evaluateIdempotency twice with identical inputs yields identical decisionId, requestHash, and auditTrail', () => {
    const input = {
      config: BASE_CONFIG,
      incoming: makeIncoming({
        headers: { 'X-Tenant-Id': 'tenant-a', 'X-Region': 'us-east-1' }
      }),
      now: T0
    };

    const first = evaluateIdempotency(input);
    const second = evaluateIdempotency(input);

    expect(second).toEqual(first);
    expect(second.decisionId).toBe(first.decisionId);
    expect(second.requestHash).toBe(first.requestHash);
    expect(second.auditTrail).toEqual(first.auditTrail);
  });

  it('normalizes fingerprinted headers case-insensitively and rejects invalid record windows', () => {
    const hashLower = computeRequestHash(
      makeIncoming({ headers: { 'x-tenant-id': 't1', 'x-region': 'us' } })
    );
    const hashUpper = computeRequestHash(
      makeIncoming({ headers: { 'X-Region': 'us', 'X-Tenant-Id': 't1' } })
    );
    expect(hashLower).toBe(hashUpper);

    const invalidWindowRecord: StoredIdempotencyRecord = {
      idempotencyKey: 'idem-order-12345',
      requestHash: hashLower,
      status: 'COMPLETED',
      createdAt: '2026-07-02T00:00:00.000Z',
      expiresAt: '2026-07-01T00:00:00.000Z'
    };

    expect(() =>
      evaluateIdempotency({
        config: BASE_CONFIG,
        incoming: makeIncoming(),
        existingRecord: invalidWindowRecord,
        now: T0
      })
    ).toThrow(DomainValidationError);
  });
});
