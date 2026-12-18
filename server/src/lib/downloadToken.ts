import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { config } from "../config.js";

const TOKEN_DOMAIN_SEPARATOR = "mindvault-download-token-v1";
const DEFAULT_DOWNLOAD_TOKEN_TTL_SECONDS = 900;

export interface DownloadTokenClaims {
  paymentId: string;
  resourceId: string;
  payerAddress: string;
}

export interface DownloadTokenPayload extends DownloadTokenClaims {
  iat: number;
  exp: number;
}

export interface SignDownloadTokenOptions {
  ttlSeconds?: number;
  nowMs?: number;
  secret?: string;
}

export interface SignedDownloadToken {
  token: string;
  expiresAt: number;
  payload: DownloadTokenPayload;
}

export type DownloadTokenInvalidReason =
  "malformed" | "invalid_signature" | "expired" | "resource_mismatch";

export type VerifyDownloadTokenResult =
  | { valid: true; payload: DownloadTokenPayload }
  | { valid: false; reason: DownloadTokenInvalidReason };

export interface VerifyDownloadTokenOptions {
  expectedResourceId?: string;
  nowMs?: number;
  secret?: string;
}

/**
 * Derive the 32-byte HMAC key used to sign short-lived download tokens.
 * Prefers an explicit secret, then `config.DOWNLOAD_TOKEN_SECRET`, then
 * derives a domain-separated key from existing server secret material.
 */
export function deriveDownloadTokenKey(secret?: string): Buffer {
  const raw =
    secret ??
    config.DOWNLOAD_TOKEN_SECRET ??
    config.SUPABASE_SERVICE_KEY ??
    config.AGENT_SECRET_KEY ??
    "";

  return createHash("sha256").update(`${TOKEN_DOMAIN_SEPARATOR}:${raw}`).digest();
}

function signPayloadEncoded(encodedPayload: string, key: Buffer): string {
  return createHmac("sha256", key).update(encodedPayload).digest("base64url");
}

/**
 * Issue a short-lived HMAC-SHA256 signed download token bound to
 * `(paymentId, resourceId, payerAddress)`.
 */
export function signDownloadToken(
  claims: DownloadTokenClaims,
  options: SignDownloadTokenOptions = {},
): SignedDownloadToken {
  const nowSec = Math.floor((options.nowMs ?? Date.now()) / 1000);
  const ttlSeconds =
    options.ttlSeconds ?? config.DOWNLOAD_TOKEN_TTL_SECONDS ?? DEFAULT_DOWNLOAD_TOKEN_TTL_SECONDS;
  const exp = nowSec + Math.max(1, Math.floor(ttlSeconds));

  const payload: DownloadTokenPayload = {
    paymentId: claims.paymentId,
    resourceId: claims.resourceId,
    payerAddress: claims.payerAddress,
    iat: nowSec,
    exp,
  };

  const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const key = deriveDownloadTokenKey(options.secret);
  const signature = signPayloadEncoded(encodedPayload, key);

  return {
    token: `${encodedPayload}.${signature}`,
    expiresAt: exp,
    payload,
  };
}

/**
 * Verify a signed download token's HMAC signature, structure, expiration,
 * and optional expected `resourceId`.
 */
export function verifyDownloadToken(
  token: string,
  options: VerifyDownloadTokenOptions = {},
): VerifyDownloadTokenResult {
  if (typeof token !== "string") {
    return { valid: false, reason: "malformed" };
  }

  const parts = token.trim().split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { valid: false, reason: "malformed" };
  }

  const [encodedPayload, providedSig] = parts;
  const key = deriveDownloadTokenKey(options.secret);
  const expectedSig = signPayloadEncoded(encodedPayload, key);

  const providedBuf = Buffer.from(providedSig, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
    return { valid: false, reason: "invalid_signature" };
  }

  let parsed: unknown;
  try {
    const json = Buffer.from(encodedPayload, "base64url").toString("utf8");
    parsed = JSON.parse(json);
  } catch {
    return { valid: false, reason: "malformed" };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { valid: false, reason: "malformed" };
  }

  const record = parsed as Record<string, unknown>;
  if (
    typeof record.paymentId !== "string" ||
    !record.paymentId ||
    typeof record.resourceId !== "string" ||
    !record.resourceId ||
    typeof record.payerAddress !== "string" ||
    !record.payerAddress ||
    typeof record.iat !== "number" ||
    !Number.isFinite(record.iat) ||
    typeof record.exp !== "number" ||
    !Number.isFinite(record.exp)
  ) {
    return { valid: false, reason: "malformed" };
  }

  const payload: DownloadTokenPayload = {
    paymentId: record.paymentId,
    resourceId: record.resourceId,
    payerAddress: record.payerAddress,
    iat: record.iat,
    exp: record.exp,
  };

  if (options.expectedResourceId && payload.resourceId !== options.expectedResourceId) {
    return { valid: false, reason: "resource_mismatch" };
  }

  const nowSec = Math.floor((options.nowMs ?? Date.now()) / 1000);
  if (nowSec >= payload.exp) {
    return { valid: false, reason: "expired" };
  }

  return { valid: true, payload };
}

/**
 * Extract a resumable download token from request headers or query params.
 * Checks `X-Download-Token`, `Authorization: Bearer <token>`, then `?downloadToken=`.
 */
export function extractDownloadToken(req: {
  headers?: Record<string, unknown>;
  query?: Record<string, unknown>;
}): string | null {
  const headerToken = req.headers?.["x-download-token"];
  if (typeof headerToken === "string" && headerToken.trim().length > 0) {
    return headerToken.trim();
  }

  const authHeader = req.headers?.authorization;
  if (typeof authHeader === "string") {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (match?.[1]?.trim()) {
      return match[1].trim();
    }
  }

  const queryToken = req.query?.downloadToken;
  if (typeof queryToken === "string" && queryToken.trim().length > 0) {
    return queryToken.trim();
  }

  return null;
}
