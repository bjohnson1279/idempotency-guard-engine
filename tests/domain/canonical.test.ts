import { describe, expect, it } from 'vitest';
import {
  computeDecisionId,
  computeRequestHash,
  DomainValidationError,
  evaluateIdempotency
} from '../../src/domain/index.js';

const hash = (body: unknown, headers?: Record<string, string>): string =>
  computeRequestHash({ method: 'POST', path: '/orders', body, headers });

function errorCode(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return error instanceof DomainValidationError ? error.code : String(error);
  }
  return undefined;
}

describe('request fingerprinting', () => {
  it('keeps the hash of plain JSON requests stable across releases', () => {
    // Stored records hold these hashes, so a change here breaks replay for existing keys.
    expect(
      computeRequestHash({
        method: 'POST',
        path: '/x',
        body: { b: [1, null, -0, 1.5, 'é'], a: { z: true, y: undefined }, 10: 1, 9: 2 },
        headers: { 'X-Tenant': 't' }
      })
    ).toBe('d474c9706c26e02199cb3874d3b4675d05f046765477bad657357ea34932105e');
  });

  it('distinguishes bodies that differ only under a __proto__ key', () => {
    const a = hash(JSON.parse('{"__proto__":{"amount":1}}'));
    const b = hash(JSON.parse('{"__proto__":{"amount":2}}'));
    expect(new Set([a, b, hash({})]).size).toBe(3);
  });

  it('fingerprints a Date as the ISO string it has on the wire', () => {
    const at = '2026-01-01T00:00:00.000Z';
    expect(hash({ at: new Date(at) })).toBe(hash({ at }));
    expect(hash({ at: new Date(at) })).not.toBe(hash({ at: new Date(0) }));
  });

  it('honours toJSON and fingerprints class instances by their fields', () => {
    class Order {
      constructor(readonly id: number) {}
    }
    expect(hash(new Order(1))).toBe(hash({ id: 1 }));
    expect(hash({ v: { toJSON: (key: string) => `${key}!` } })).toBe(hash({ v: 'v!' }));
    expect(hash(Buffer.from('a'))).not.toBe(hash(Buffer.from('b')));
  });

  it.each([
    ['BigInt', 1n],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['invalid Date', new Date(Number.NaN)],
    ['Map', new Map([['a', 1]])],
    ['Set', new Set([1])],
    ['RegExp', /a/],
    ['typed array', new Uint8Array([1])],
    ['function', () => 1],
    ['symbol', Symbol('a')]
  ])('rejects a body containing a %s and names its location', (_name, value) => {
    expect(errorCode(() => hash({ items: [value] }))).toBe('UNSUPPORTED_PAYLOAD_VALUE');
    expect(() => hash({ items: [value] })).toThrow('body.items.0');
  });

  it('rejects headers that differ only by case but carry different values', () => {
    expect(errorCode(() => hash({}, { 'X-Tenant': 'a', 'x-tenant': 'b' }))).toBe(
      'CONFLICTING_HEADERS'
    );
    expect(hash({}, { 'X-Tenant': 'a', 'x-tenant': 'a' })).toBe(hash({}, { 'x-tenant': 'a' }));
  });

  it('still evaluates against a stored response that holds non-JSON values', () => {
    const incoming = {
      idempotencyKey: 'k',
      method: 'POST',
      path: '/orders',
      body: {},
      receivedAt: '2026-01-01T00:00:00.000Z'
    };
    const decision = evaluateIdempotency({
      config: { ttlSeconds: 60, inFlightLockTimeoutSeconds: 5 },
      incoming,
      existingRecord: {
        idempotencyKey: 'k',
        requestHash: computeRequestHash(incoming),
        status: 'COMPLETED',
        createdAt: '2026-01-01T00:00:00.000Z',
        expiresAt: '2026-01-01T00:01:00.000Z',
        response: { statusCode: 200, body: { total: 1n } }
      },
      now: '2026-01-01T00:00:01.000Z'
    });
    expect(decision.action).toBe('REPLAY_CACHED_RESPONSE');
    expect(computeDecisionId({ total: Number.NaN })).toMatch(/^[a-f0-9]{64}$/);
  });
});
