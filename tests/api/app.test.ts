import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/api/app.js';

describe('HTTP API (Fastify inject)', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp({ logger: false, enableDocs: true });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('10a. GET /health returns 200 OK', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/health'
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      status: 'ok',
      service: 'idempotency-guard-engine',
      version: '1.0.0'
    });
  });

  it('10b. POST /v1/idempotency/evaluate returns 200 with deterministic IdempotencyDecision', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/idempotency/evaluate',
      payload: {
        config: {
          ttlSeconds: 3600,
          inFlightLockTimeoutSeconds: 30
        },
        incoming: {
          idempotencyKey: 'pay-evt-1001',
          method: 'POST',
          path: '/v1/charges',
          body: { b: 2, a: 1 },
          receivedAt: '2026-07-01T12:00:00.000Z'
        },
        now: '2026-07-01T12:00:00.000Z'
      }
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.action).toBe('EXECUTE_NEW');
    expect(body.httpStatus).toBe(202);
    expect(body.reasonCode).toBe('NEW_KEY');
    expect(body.requestHash).toMatch(/^[a-f0-9]{64}$/);
    expect(body.decisionId).toMatch(/^[a-f0-9]{64}$/);
    expect(body.nextRecordState.status).toBe('IN_FLIGHT');
    expect(body.nextRecordState.lockedUntil).toBe('2026-07-01T12:00:30.000Z');
    expect(body.nextRecordState.expiresAt).toBe('2026-07-01T13:00:00.000Z');
  });

  it('10c. POST /v1/idempotency/evaluate returns 400 RFC 7807 application/problem+json on schema validation error', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/idempotency/evaluate',
      payload: {
        config: {
          ttlSeconds: -10,
          inFlightLockTimeoutSeconds: 0
        },
        incoming: {
          idempotencyKey: 'pay-evt-1001',
          method: '',
          path: '/v1/charges',
          body: {},
          receivedAt: 'not-a-timestamp'
        },
        now: 'bad-time'
      }
    });

    expect(res.statusCode).toBe(400);
    expect(res.headers['content-type']).toContain('application/problem+json');
    const body = res.json();
    expect(body.status).toBe(400);
    expect(body.title).toBe('Validation Error');
    expect(body.instance).toBe('/v1/idempotency/evaluate');
    expect(Array.isArray(body.errors)).toBe(true);
    expect(body.errors.length).toBeGreaterThan(0);
  });

  it('10d. POST /v1/idempotency/evaluate returns 422 RFC 7807 application/problem+json on domain validation error', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/idempotency/evaluate',
      payload: {
        config: {
          ttlSeconds: 3600,
          inFlightLockTimeoutSeconds: 30
        },
        incoming: {
          idempotencyKey: 'pay-evt-1002',
          method: 'POST',
          path: '/v1/charges',
          body: { amount: 500 },
          receivedAt: '2026-07-01T12:00:00.000Z'
        },
        existingRecord: {
          idempotencyKey: 'pay-evt-1002',
          requestHash: 'a'.repeat(64),
          status: 'COMPLETED',
          createdAt: '2026-07-02T12:00:00.000Z',
          expiresAt: '2026-07-01T12:00:00.000Z'
        },
        now: '2026-07-01T12:00:00.000Z'
      }
    });

    expect(res.statusCode).toBe(422);
    expect(res.headers['content-type']).toContain('application/problem+json');
    const body = res.json();
    expect(body.status).toBe(422);
    expect(body.title).toBe('Domain Validation Error');
    expect(body.code).toBe('INVALID_RECORD_WINDOW');
    expect(body.instance).toBe('/v1/idempotency/evaluate');
  });

  it('10e. GET /docs/json serves OpenAPI 3.1 specification when enableDocs is true', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/docs/json'
    });

    expect(res.statusCode).toBe(200);
    const spec = res.json();
    expect(spec.openapi).toBe('3.1.0');
    expect(spec.info.title).toBe('idempotency-guard-engine API');
    expect(spec.paths['/health']).toBeDefined();
    expect(spec.paths['/v1/idempotency/evaluate']).toBeDefined();
  });

  it('10f. disables /docs/json when enableDocs is false (AWS Lambda profile)', async () => {
    const lambdaApp = await buildApp({ logger: false, enableDocs: false });
    await lambdaApp.ready();

    const res = await lambdaApp.inject({
      method: 'GET',
      url: '/docs/json'
    });

    expect(res.statusCode).toBe(404);
    await lambdaApp.close();
  });
});
