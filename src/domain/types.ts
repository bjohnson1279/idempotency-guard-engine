export type HashAlgorithm = 'sha256';

export interface IdempotencyConfig {
  /** Lifetime of an idempotency record in seconds before it can be reclaimed. */
  ttlSeconds: number;
  /** Maximum duration in seconds an IN_FLIGHT record holds its lock before becoming stale. */
  inFlightLockTimeoutSeconds: number;
  /** Maximum allowed character length of an idempotency key (default: 255). */
  maxKeyLength?: number;
  /** Cryptographic hash algorithm for payload fingerprinting (default: 'sha256'). */
  hashAlgorithm?: HashAlgorithm;
  /** Whether empty/blank idempotency keys are permitted (default: false). */
  allowEmptyKey?: boolean;
}

export interface ResolvedIdempotencyConfig {
  ttlSeconds: number;
  inFlightLockTimeoutSeconds: number;
  maxKeyLength: number;
  hashAlgorithm: HashAlgorithm;
  allowEmptyKey: boolean;
}

export interface IncomingRequest {
  idempotencyKey: string;
  method: string;
  path: string;
  body: unknown;
  headers?: Record<string, string>;
  /** ISO-8601 UTC timestamp when the request was received. */
  receivedAt: string;
}

export interface CachedResponse {
  statusCode: number;
  body: unknown;
  headers?: Record<string, string>;
}

export type IdempotencyRecordStatus = 'IN_FLIGHT' | 'COMPLETED';

export interface StoredIdempotencyRecord {
  idempotencyKey: string;
  /** Canonical SHA-256 hex digest of the fingerprinted request. */
  requestHash: string;
  status: IdempotencyRecordStatus;
  createdAt: string;
  expiresAt: string;
  lockedUntil?: string;
  completedAt?: string;
  response?: CachedResponse;
}

export type IdempotencyAction =
  | 'EXECUTE_NEW'
  | 'REPLAY_CACHED_RESPONSE'
  | 'REJECT_PAYLOAD_MISMATCH'
  | 'REJECT_IN_FLIGHT'
  | 'REJECT_INVALID_KEY';

export type IdempotencyHttpStatus = 200 | 202 | 400 | 409 | 422;

export type IdempotencyReasonCode =
  | 'NEW_KEY'
  | 'EXPIRED_KEY_RECLAIMED'
  | 'STALE_LOCK_RECLAIMED'
  | 'CACHED_HIT'
  | 'PAYLOAD_HASH_CONFLICT'
  | 'CONCURRENT_IN_FLIGHT'
  | 'KEY_TOO_LONG'
  | 'EMPTY_KEY';

export interface AuditEntry {
  step: string;
  outcome: string;
  detail: string;
  timestamp: string;
}

export interface IdempotencyDecision {
  /** Deterministic SHA-256 hash of the canonical evaluation inputs. */
  decisionId: string;
  action: IdempotencyAction;
  /** Suggested HTTP transport status code (pure data). */
  httpStatus: IdempotencyHttpStatus;
  /** Canonical SHA-256 fingerprint of (method, path, canonicalBody[, headers]). */
  requestHash: string;
  /** Suggested retry delay in seconds when action === 'REJECT_IN_FLIGHT'. */
  retryAfterSeconds?: number;
  /** Pure descriptor of the next record state to persist (never mutates external storage). */
  nextRecordState?: StoredIdempotencyRecord;
  /** Cached HTTP response when action === 'REPLAY_CACHED_RESPONSE'. */
  replayedResponse?: CachedResponse;
  reasonCode: IdempotencyReasonCode;
  auditTrail: AuditEntry[];
}

export interface EvaluateIdempotencyInput {
  config: IdempotencyConfig;
  incoming: IncomingRequest;
  existingRecord?: StoredIdempotencyRecord | null;
  /** Evaluation reference time as an ISO-8601 UTC timestamp. */
  now: string;
}

export interface CompleteIdempotencyRecordInput {
  record: StoredIdempotencyRecord;
  response: CachedResponse;
  /** Completion time as an ISO-8601 UTC timestamp. */
  completedAt: string;
}

export class DomainValidationError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'DomainValidationError';
  }
}
