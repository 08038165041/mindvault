import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/** SHA-256 hex digest of an empty body (used for DELETE and bodyless POST). */
export const EMPTY_BODY_HASH = createHash("sha256").update(Buffer.alloc(0)).digest("hex");

const SHA256_HEX_LENGTH = 64;
const SHA256_BYTE_LENGTH = 32;
const HEX_SHA256_RE = /^[0-9a-f]{64}$/i;

export function hashRequestBody(body: Buffer | string): string {
  const buf = typeof body === "string" ? Buffer.from(body, "utf8") : body;
  return createHash("sha256").update(buf).digest("hex");
}

/**
 * Canonical SHA-256 of multipart publish fields. Form keys are sorted; when a
 * file is present its raw bytes are hashed and included as `file=<hex>`.
 */
export function hashMultipartBody(
  fields: Record<string, unknown>,
  file?: { buffer: Buffer },
): string {
  const sortedKeys = Object.keys(fields).sort();
  const lines = sortedKeys.map((key) => `${key}=${String(fields[key] ?? "")}`);
  if (file) {
    lines.push(`file=${createHash("sha256").update(file.buffer).digest("hex")}`);
  }
  return hashRequestBody(lines.join("\n"));
}

/**
 * Canonicalizes a query string by sorting parameters deterministically by
 * `(key, value)` in UTF-16 code-unit order and re-encoding via URLSearchParams.
 */
export function canonicalizeQueryString(query: string): string {
  const trimmed = query.startsWith("?") ? query.slice(1) : query;
  if (!trimmed) {
    return "";
  }
  const entries = Array.from(new URLSearchParams(trimmed).entries());
  entries.sort(([kA, vA], [kB, vB]) => {
    if (kA !== kB) {
      return kA < kB ? -1 : 1;
    }
    if (vA !== vB) {
      return vA < vB ? -1 : 1;
    }
    return 0;
  });
  const sorted = new URLSearchParams();
  for (const [k, v] of entries) {
    sorted.append(k, v);
  }
  return sorted.toString();
}

/**
 * Path and canonically sorted query string from the request URL (no scheme/host/fragment).
 */
export function canonicalizeRequestPath(originalUrl: string): string {
  const hashIndex = originalUrl.indexOf("#");
  const withoutHash = hashIndex === -1 ? originalUrl : originalUrl.slice(0, hashIndex);
  const queryIndex = withoutHash.indexOf("?");
  if (queryIndex === -1) {
    return withoutHash;
  }
  const pathname = withoutHash.slice(0, queryIndex);
  const canonicalQuery = canonicalizeQueryString(withoutHash.slice(queryIndex + 1));
  return canonicalQuery ? `${pathname}?${canonicalQuery}` : pathname;
}

/** Path and canonically sorted query string from the request URL (no scheme/host). */
export function getRequestPath(originalUrl: string): string {
  return canonicalizeRequestPath(originalUrl);
}

export interface CanonicalStringParams {
  method: string;
  path: string;
  timestamp: string;
  bodyHash: string;
  nonce?: string;
  idempotencyKey?: string;
}

export function buildCanonicalString(params: CanonicalStringParams): string {
  const canonicalPath = canonicalizeRequestPath(params.path);
  const parts = [params.method.toUpperCase(), canonicalPath, params.timestamp];
  if (params.nonce !== undefined && params.nonce !== "") {
    parts.push(params.nonce);
  }
  parts.push(params.bodyHash);
  if (params.idempotencyKey) {
    parts.push(params.idempotencyKey);
  }
  return parts.join("\n");
}

export function computeRequestSignature(secret: string, canonical: string): string {
  return createHmac("sha256", secret).update(canonical, "utf8").digest("hex");
}

export function signPublisherRequest(
  params: CanonicalStringParams & { secret: string },
): string {
  const canonical = buildCanonicalString(params);
  return computeRequestSignature(params.secret, canonical);
}

export function verifyRequestSignature(
  params: CanonicalStringParams & { secret: string; signature: string },
): boolean {
  const expected = signPublisherRequest(params);
  return timingSafeEqualHex(expected, params.signature);
}

/**
 * Constant-time comparison over equal-length buffers using `crypto.timingSafeEqual`.
 * When buffer lengths differ, still executes `timingSafeEqual` over equal-length
 * buffers so all code paths traverse constant-time comparison before returning false.
 */
export function timingSafeEqualBuffers(a: Buffer, b: Buffer): boolean {
  if (a.length === b.length) {
    return timingSafeEqual(a, b);
  }
  const dummy = Buffer.alloc(a.length);
  timingSafeEqual(a, dummy);
  return false;
}

/**
 * Constant-time comparison of two 64-character SHA-256/HMAC-SHA256 hex digests.
 * Validates strict hex encoding (preventing Buffer.from truncation) and always
 * runs `crypto.timingSafeEqual` over equal-length 32-byte buffers.
 */
export function timingSafeEqualHex(a: string, b: string): boolean {
  const aValid = a.length === SHA256_HEX_LENGTH && HEX_SHA256_RE.test(a);
  const bValid = b.length === SHA256_HEX_LENGTH && HEX_SHA256_RE.test(b);
  const bufA = aValid ? Buffer.from(a, "hex") : Buffer.alloc(SHA256_BYTE_LENGTH);
  const bufB = bValid ? Buffer.from(b, "hex") : Buffer.alloc(SHA256_BYTE_LENGTH);
  const equal = timingSafeEqualBuffers(bufA, bufB);
  return aValid && bValid && equal;
}

export function isTimestampWithinSkew(
  timestampSeconds: number,
  nowMs: number,
  maxSkewMs: number,
): boolean {
  if (!Number.isFinite(timestampSeconds) || !Number.isFinite(nowMs) || !Number.isFinite(maxSkewMs)) {
    return false;
  }
  if (maxSkewMs < 0) {
    return false;
  }
  const requestMs = timestampSeconds * 1000;
  return Math.abs(nowMs - requestMs) <= maxSkewMs;
}
