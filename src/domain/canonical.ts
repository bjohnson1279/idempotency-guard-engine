import { createHash } from 'node:crypto';
import { DomainValidationError, type HashAlgorithm, type IncomingRequest } from './types.js';

function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

type UnsupportedValueHandler = (description: string, path: string) => null;

function rejectUnsupported(description: string, path: string): never {
  throw new DomainValidationError(
    'UNSUPPORTED_PAYLOAD_VALUE',
    `Cannot fingerprint ${description} at '${path || '(root)'}'; convert it to a JSON value first.`
  );
}

function hasToJson(value: object): value is { toJSON(key: string): unknown } {
  return typeof (value as { toJSON?: unknown }).toJSON === 'function';
}

function canonicalize(
  input: unknown,
  key: string,
  path: string,
  onUnsupported: UnsupportedValueHandler
): unknown {
  let value = input;

  if (typeof value === 'object' && value !== null && hasToJson(value)) {
    // An invalid Date serializes to null, which would match a genuine null.
    if (value instanceof Date && Number.isNaN(value.getTime())) {
      return onUnsupported('an invalid Date', path);
    }
    value = value.toJSON(key);
  }

  if (value === null || value === undefined) {
    return null;
  }

  if (typeof value === 'boolean' || typeof value === 'string') {
    return value;
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return onUnsupported(String(value), path);
    }
    return Object.is(value, -0) ? 0 : value;
  }

  const childPath = (childKey: string | number): string =>
    path ? `${path}.${childKey}` : String(childKey);

  if (Array.isArray(value)) {
    return Array.from(value, (item, index) =>
      canonicalize(item, String(index), childPath(index), onUnsupported)
    );
  }

  if (typeof value === 'object') {
    // Maps, Sets, typed arrays and similar keep their contents outside enumerable properties.
    const tag = Object.prototype.toString.call(value).slice(8, -1);
    if (tag !== 'Object') {
      return onUnsupported(`a ${tag}`, path);
    }

    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .sort(compareCodeUnits)
      .filter((entryKey) => record[entryKey] !== undefined)
      .map((entryKey) => [
        entryKey,
        canonicalize(record[entryKey], entryKey, childPath(entryKey), onUnsupported)
      ]);
    // Unlike assignment, fromEntries keeps '__proto__' as an ordinary key.
    return Object.fromEntries(entries);
  }

  return onUnsupported(`a ${typeof value}`, path);
}

/**
 * Recursively converts a JSON-serializable value into a canonical form with
 * lexicographically sorted object keys and normalized primitives. Like JSON.stringify,
 * it honours toJSON and drops undefined properties.
 *
 * @throws DomainValidationError UNSUPPORTED_PAYLOAD_VALUE for values JSON cannot represent,
 * such as BigInt, NaN, Map and Set, because distinct values would become indistinguishable.
 */
export function canonicalizeValue(value: unknown): unknown {
  return canonicalize(value, '', '', rejectUnsupported);
}

/**
 * Produces a deterministic, whitespace-free canonical JSON string.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value));
}

/**
 * Computes a lowercase hexadecimal cryptographic digest for UTF-8 text.
 */
export function hashString(input: string, algorithm: HashAlgorithm = 'sha256'): string {
  return createHash(algorithm).update(input, 'utf8').digest('hex');
}

function normalizeHeaders(headers?: Record<string, string>): Record<string, string> | undefined {
  if (!headers) {
    return undefined;
  }
  const entries = Object.entries(headers);
  if (entries.length === 0) {
    return undefined;
  }

  const normalized = new Map<string, string>();
  for (const [name, value] of entries) {
    const key = name.trim().toLowerCase();
    const previous = normalized.get(key);
    if (previous !== undefined && previous !== value) {
      throw new DomainValidationError(
        'CONFLICTING_HEADERS',
        `Header '${key}' appears more than once with different values.`
      );
    }
    normalized.set(key, value);
  }
  return Object.fromEntries(normalized);
}

/**
 * Computes a deterministic SHA-256 fingerprint of an incoming request's
 * method, path, canonicalized body, and optional fingerprinted headers.
 */
export function computeRequestHash(
  incoming: Pick<IncomingRequest, 'method' | 'path' | 'body' | 'headers'>,
  algorithm: HashAlgorithm = 'sha256'
): string {
  const normalizedHeaders = normalizeHeaders(incoming.headers);
  const fingerprintPayload: Record<string, unknown> = {
    method: incoming.method.trim().toUpperCase(),
    path: incoming.path,
    body: incoming.body === undefined ? null : incoming.body
  };

  if (normalizedHeaders !== undefined) {
    fingerprintPayload.headers = normalizedHeaders;
  }

  return hashString(canonicalJson(fingerprintPayload), algorithm);
}

/**
 * Computes a deterministic SHA-256 decision identifier from canonical evaluation inputs.
 * Values JSON cannot represent count as null here: the identifier gates nothing, and a
 * stored response containing one must not block evaluation.
 */
export function computeDecisionId(input: unknown, algorithm: HashAlgorithm = 'sha256'): string {
  return hashString(JSON.stringify(canonicalize(input, '', '', () => null)), algorithm);
}
