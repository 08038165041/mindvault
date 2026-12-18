import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const WEBHOOK_SIGNATURE_HEADER = "X-MindVault-Signature";
export const WEBHOOK_EVENT_HEADER = "X-MindVault-Event";
export const WEBHOOK_DELIVERY_HEADER = "X-MindVault-Delivery";
export const WEBHOOK_TIMESTAMP_HEADER = "X-MindVault-Timestamp";

const DEFAULT_TOLERANCE_SECONDS = 300;

/**
 * Generate a high-entropy signing secret for a publisher webhook.
 */
export function generateWebhookSecret(): string {
  return `whsec_${randomBytes(32).toString("hex")}`;
}

/**
 * Return a redacted display version of a webhook secret safe for list endpoints.
 */
export function maskWebhookSecret(secret: string): string {
  if (secret.length <= 10) return "****";
  return `${secret.slice(0, 6)}...${secret.slice(-4)}`;
}

/**
 * Sign an outbound webhook payload using HMAC-SHA256 over `<timestamp>.<rawBody>`.
 * Header format: `t=<unix_seconds>,v1=<hex_digest>`
 */
export function signWebhookPayload(
  rawBody: string,
  secret: string,
  timestampSeconds: number = Math.floor(Date.now() / 1000),
): { header: string; timestamp: number; signature: string } {
  const signedPayload = `${timestampSeconds}.${rawBody}`;
  const signature = createHmac("sha256", secret).update(signedPayload, "utf8").digest("hex");
  return {
    header: `t=${timestampSeconds},v1=${signature}`,
    timestamp: timestampSeconds,
    signature,
  };
}

export interface VerifyWebhookSignatureOptions {
  nowSeconds?: number;
  toleranceSeconds?: number;
}

/**
 * Verify an `X-MindVault-Signature` header (`t=<ts>,v1=<hex>`) against the raw body
 * and signing secret using constant-time comparison and replay-window enforcement.
 */
export function verifyWebhookSignature(
  rawBody: string,
  signatureHeader: string,
  secret: string,
  options: VerifyWebhookSignatureOptions = {},
): boolean {
  if (!signatureHeader || !secret) return false;

  const parts = signatureHeader.split(",").map((p) => p.trim());
  let timestampRaw: string | undefined;
  const v1Signatures: string[] = [];

  for (const part of parts) {
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key === "t" && !timestampRaw) {
      timestampRaw = val;
    } else if (key === "v1" && val) {
      v1Signatures.push(val);
    }
  }

  if (!timestampRaw || !/^\d+$/.test(timestampRaw) || v1Signatures.length === 0) {
    return false;
  }

  const timestamp = Number(timestampRaw);
  const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const toleranceSeconds = options.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;

  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    return false;
  }

  const expected = signWebhookPayload(rawBody, secret, timestamp).signature;
  const expectedBuf = Buffer.from(expected, "utf8");

  return v1Signatures.some((candidate) => {
    if (!/^[0-9a-f]+$/i.test(candidate)) return false;
    const candidateBuf = Buffer.from(candidate.toLowerCase(), "utf8");
    if (candidateBuf.length !== expectedBuf.length) return false;
    return timingSafeEqual(candidateBuf, expectedBuf);
  });
}
