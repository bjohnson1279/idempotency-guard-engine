import { z } from 'zod';

export const IsoTimestampSchema = z.iso.datetime({ offset: true });

export const Sha256HexSchema = z.string().regex(/^[a-f0-9]{64}$/);

export const HashAlgorithmSchema = z.enum(['sha256']);

export const IdempotencyConfigSchema = z
  .object({
    ttlSeconds: z.number().positive(),
    inFlightLockTimeoutSeconds: z.number().positive(),
    maxKeyLength: z.number().int().positive().default(255),
    hashAlgorithm: HashAlgorithmSchema.default('sha256'),
    allowEmptyKey: z.boolean().default(false)
  })
  .strict();

export const IncomingRequestSchema = z
  .object({
    idempotencyKey: z.string(),
    method: z.string().min(1),
    path: z.string().min(1),
    body: z.unknown(),
    headers: z.record(z.string(), z.string()).optional(),
    receivedAt: IsoTimestampSchema
  })
  .strict();

export const CachedResponseSchema = z
  .object({
    statusCode: z.number().int().min(100).max(599),
    body: z.unknown(),
    headers: z.record(z.string(), z.string()).optional()
  })
  .strict();

export const IdempotencyRecordStatusSchema = z.enum(['IN_FLIGHT', 'COMPLETED']);

export const StoredIdempotencyRecordSchema = z
  .object({
    idempotencyKey: z.string(),
    requestHash: Sha256HexSchema,
    status: IdempotencyRecordStatusSchema,
    createdAt: IsoTimestampSchema,
    expiresAt: IsoTimestampSchema,
    lockedUntil: IsoTimestampSchema.optional(),
    completedAt: IsoTimestampSchema.optional(),
    response: CachedResponseSchema.optional()
  })
  .strict();

export const EvaluateIdempotencyRequestSchema = z
  .object({
    config: IdempotencyConfigSchema,
    incoming: IncomingRequestSchema,
    existingRecord: StoredIdempotencyRecordSchema.nullable().optional(),
    now: IsoTimestampSchema
  })
  .strict();

export const IdempotencyActionSchema = z.enum([
  'EXECUTE_NEW',
  'REPLAY_CACHED_RESPONSE',
  'REJECT_PAYLOAD_MISMATCH',
  'REJECT_IN_FLIGHT',
  'REJECT_INVALID_KEY'
]);

export const IdempotencyHttpStatusSchema = z.union([
  z.literal(200),
  z.literal(202),
  z.literal(400),
  z.literal(409),
  z.literal(422)
]);

export const IdempotencyReasonCodeSchema = z.enum([
  'NEW_KEY',
  'EXPIRED_KEY_RECLAIMED',
  'STALE_LOCK_RECLAIMED',
  'CACHED_HIT',
  'PAYLOAD_HASH_CONFLICT',
  'CONCURRENT_IN_FLIGHT',
  'KEY_TOO_LONG',
  'EMPTY_KEY'
]);

export const AuditEntrySchema = z
  .object({
    step: z.string().min(1),
    outcome: z.string().min(1),
    detail: z.string(),
    timestamp: IsoTimestampSchema
  })
  .strict();

export const IdempotencyDecisionSchema = z
  .object({
    decisionId: Sha256HexSchema,
    action: IdempotencyActionSchema,
    httpStatus: IdempotencyHttpStatusSchema,
    requestHash: Sha256HexSchema,
    retryAfterSeconds: z.number().int().positive().optional(),
    nextRecordState: StoredIdempotencyRecordSchema.optional(),
    replayedResponse: CachedResponseSchema.optional(),
    reasonCode: IdempotencyReasonCodeSchema,
    auditTrail: z.array(AuditEntrySchema)
  })
  .strict();

export const HealthResponseSchema = z
  .object({
    status: z.literal('ok'),
    service: z.literal('idempotency-guard-engine'),
    version: z.string()
  })
  .strict();

export const ProblemDetailsSchema = z
  .object({
    type: z.string(),
    title: z.string(),
    status: z.number().int(),
    detail: z.string(),
    instance: z.string(),
    code: z.string().optional(),
    errors: z
      .array(
        z
          .object({
            path: z.string(),
            message: z.string()
          })
          .strict()
      )
      .optional()
  })
  .strict();

export type IdempotencyConfigInput = z.input<typeof IdempotencyConfigSchema>;
export type EvaluateIdempotencyRequest = z.infer<typeof EvaluateIdempotencyRequestSchema>;
export type IdempotencyDecisionDto = z.infer<typeof IdempotencyDecisionSchema>;
export type HealthResponse = z.infer<typeof HealthResponseSchema>;
export type ProblemDetails = z.infer<typeof ProblemDetailsSchema>;
