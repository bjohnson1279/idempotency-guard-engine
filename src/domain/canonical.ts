import { createHash } from 'node:crypto';
import type { HashAlgorithm, IncomingRequest } from './types.js';

function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Recursively converts any JSON-serializable value into a canonical form with
 * lexicographically sorted object keys and normalized primitives.
 */
export function canonicalizeValue(value: unknown): unknown {
  if (value === null || value === undefined) {
    return null;
  }

  if (typeof value === 'boolean' || typeof value === 'string') {
    return value;
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return null;
    }
    return Object.is(value, -0) ? 0 : value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : canonicalizeValue(item)));
  }

  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sortedKeys = Object.keys(record).sort(compareCodeUnits);
    const out: Record<string, unknown> = {};
    for (const key of sortedKeys) {
      const entry = record[key];
      if (entry !== undefined) {
        out[key] = canonicalizeValue(entry);
      }
    }
    return out;
  }

  return null;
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

  const normalized: Record<string, string> = {};
  const sortedEntries = entries
    .map(([key, value]) => [key.trim().toLowerCase(), value] as const)
    .sort(([a], [b]) => compareCodeUnits(a, b));

  for (const [key, value] of sortedEntries) {
    normalized[key] = value;
  }
  return normalized;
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
 */
export function computeDecisionId(input: unknown, algorithm: HashAlgorithm = 'sha256'): string {
  return hashString(canonicalJson(input), algorithm);
}
