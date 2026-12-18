import type { Request, Response, NextFunction } from "express";
import { config } from "../config.js";
import { createTtlCache } from "../lib/ttlCache.js";
import { hashApiKey } from "../utils/crypto.js";
import {
  EMPTY_BODY_HASH,
  getRequestPath,
  hashMultipartBody,
  hashRequestBody,
  isTimestampWithinSkew,
  verifyRequestSignature,
} from "../utils/requestSignature.js";

declare global {
  namespace Express {
    interface Request {
      /** Raw request body bytes captured by express.json verify (JSON routes). */
      rawBody?: Buffer;
    }
  }
}

const UNIX_SECONDS_RE = /^\d+$/;
const HEADER_CONTROL_CHARS_RE = /[\r\n]/;
const MAX_NONCE_LENGTH = 256;
const DEFAULT_REPLAY_STORE_MAX_SIZE = 100_000;
const DEFAULT_REPLAY_TTL_MS = 600_000;

export interface ReplayNonceStore {
  /** Returns true if the (signer, nonce) pair is currently cached as seen. */
  has(signer: string, nonce: string): boolean;
  /** Records a seen (signer, nonce) pair for ttlMs milliseconds. */
  record(signer: string, nonce: string, ttlMs: number): void;
  /**
   * Atomically checks whether (signer, nonce) was already seen within its TTL;
   * if not seen, records it and returns true. Returns false on replay.
   */
  checkAndRecord(signer: string, nonce: string, ttlMs: number): boolean;
  /** Clears all cached replay entries (primarily for tests). */
  clear(): void;
}

export interface ReplayNonceStoreOptions {
  defaultTtlMs?: number;
  maxSize?: number;
  /** Injectable clock for deterministic tests. Defaults to live Date.now(). */
  now?: () => number;
}

function replayCacheKey(signer: string, nonce: string): string {
  return `${signer}:${nonce}`;
}

export function createReplayNonceStore(options: ReplayNonceStoreOptions = {}): ReplayNonceStore {
  // Always wrap Date.now in a lambda so Vitest fake timers work even when a store
  // is instantiated at module load time before vi.useFakeTimers() is called.
  const cache = createTtlCache<true>({
    defaultTtlMs: options.defaultTtlMs ?? DEFAULT_REPLAY_TTL_MS,
    maxSize: options.maxSize ?? DEFAULT_REPLAY_STORE_MAX_SIZE,
    now: options.now ?? (() => Date.now()),
    cacheName: "request_signature_replay",
  });

  return {
    has(signer, nonce) {
      return cache.get(replayCacheKey(signer, nonce)) === true;
    },
    record(signer, nonce, ttlMs) {
      cache.set(replayCacheKey(signer, nonce), true, ttlMs);
    },
    checkAndRecord(signer, nonce, ttlMs) {
      const key = replayCacheKey(signer, nonce);
      if (cache.get(key) === true) {
        return false;
      }
      cache.set(key, true, ttlMs);
      return true;
    },
    clear() {
      cache.clear();
    },
  };
}

const defaultReplayNonceStore = createReplayNonceStore();

export function getDefaultReplayNonceStore(): ReplayNonceStore {
  return defaultReplayNonceStore;
}

/** Test helper — clear the default replay nonce store between cases. */
export function resetReplayNonceStore(): void {
  defaultReplayNonceStore.clear();
}

function resolveBodyHash(req: Request): string {
  const contentType = req.headers["content-type"] ?? "";

  if (contentType.includes("multipart/form-data")) {
    const file = req.file as Express.Multer.File | undefined;
    return hashMultipartBody(
      (req.body as Record<string, unknown>) ?? {},
      file ? { buffer: file.buffer } : undefined,
    );
  }

  if (req.rawBody !== undefined) {
    return req.rawBody.length === 0 ? EMPTY_BODY_HASH : hashRequestBody(req.rawBody);
  }

  if (req.method === "DELETE" || req.method === "GET" || req.method === "HEAD") {
    return EMPTY_BODY_HASH;
  }

  if (typeof req.body === "string") {
    return req.body.length === 0 ? EMPTY_BODY_HASH : hashRequestBody(req.body);
  }

  if (Buffer.isBuffer(req.body)) {
    return req.body.length === 0 ? EMPTY_BODY_HASH : hashRequestBody(req.body);
  }

  if (req.body && typeof req.body === "object" && Object.keys(req.body).length > 0) {
    return hashRequestBody(JSON.stringify(req.body));
  }

  return EMPTY_BODY_HASH;
}

export interface RequestSignatureAuthOptions {
  replayStore?: ReplayNonceStore;
  now?: () => number;
}

/**
 * Factory for the HMAC-SHA256 request signature verification middleware.
 * Supports injecting an isolated replay nonce store and clock for testing.
 */
export function createRequestSignatureAuth(options: RequestSignatureAuthOptions = {}) {
  const replayStore = options.replayStore ?? defaultReplayNonceStore;
  const now = options.now ?? (() => Date.now());

  return function requestSignatureAuthMiddleware(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    if (!config.REQUIRE_REQUEST_SIGNATURE) {
      next();
      return;
    }

    const apiKey = req.headers["x-api-key"];
    if (typeof apiKey !== "string" || apiKey.length === 0) {
      res.status(401).json({ error: "Missing x-api-key header" });
      return;
    }

    const timestampHeader = req.headers["x-timestamp"];
    const signatureHeader = req.headers["x-signature"];

    if (!timestampHeader || typeof timestampHeader !== "string") {
      res.status(401).json({ error: "Missing X-Timestamp header" });
      return;
    }
    if (!signatureHeader || typeof signatureHeader !== "string") {
      res.status(401).json({ error: "Missing X-Signature header" });
      return;
    }

    if (!UNIX_SECONDS_RE.test(timestampHeader)) {
      res.status(401).json({ error: "Invalid X-Timestamp header" });
      return;
    }

    const nonceHeader = req.headers["x-nonce"];
    let nonce: string | undefined;
    if (nonceHeader !== undefined) {
      if (
        typeof nonceHeader !== "string" ||
        nonceHeader.trim().length === 0 ||
        nonceHeader.length > MAX_NONCE_LENGTH ||
        HEADER_CONTROL_CHARS_RE.test(nonceHeader)
      ) {
        res.status(401).json({ error: "Invalid X-Nonce header" });
        return;
      }
      nonce = nonceHeader;
    }

    const idempotencyHeader = req.headers["idempotency-key"];
    let idempotencyKey: string | undefined;
    if (idempotencyHeader !== undefined) {
      if (typeof idempotencyHeader !== "string" || HEADER_CONTROL_CHARS_RE.test(idempotencyHeader)) {
        res.status(401).json({ error: "Invalid Idempotency-Key header" });
        return;
      }
      idempotencyKey = idempotencyHeader || undefined;
    }

    const nowMs = now();
    const maxSkewMs = config.SIGNATURE_MAX_SKEW_MS;
    const timestampSeconds = Number(timestampHeader);
    if (!isTimestampWithinSkew(timestampSeconds, nowMs, maxSkewMs)) {
      res.status(401).json({ error: "Request timestamp outside allowed window" });
      return;
    }

    const bodyHash = resolveBodyHash(req);
    const path = getRequestPath(req.originalUrl);

    const valid = verifyRequestSignature({
      secret: apiKey,
      method: req.method,
      path,
      timestamp: timestampHeader,
      nonce,
      bodyHash,
      idempotencyKey,
      signature: signatureHeader,
    });

    if (!valid) {
      res.status(401).json({ error: "Invalid request signature" });
      return;
    }

    // Scope replay tracking by hashed signer secret (never retain raw API keys in memory)
    // and either the explicit X-Nonce or, for legacy clients without X-Nonce, the
    // verified (timestamp, signature) pair.
    const signer = hashApiKey(apiKey);
    const replayToken = nonce
      ? `nonce:${nonce}`
      : `sig:${timestampHeader}:${signatureHeader.toLowerCase()}`;
    // Keep the entry alive until the request timestamp itself falls past the clock-skew
    // window (+1ms so the exact inclusive boundary remains protected).
    const replayTtlMs = Math.max(1, timestampSeconds * 1000 + maxSkewMs - nowMs + 1);

    if (!replayStore.checkAndRecord(signer, replayToken, replayTtlMs)) {
      res.status(401).json({
        error: "replay_detected",
        message: "Request replay detected",
      });
      return;
    }

    next();
  };
}

/**
 * Optional HMAC-SHA256 request signature verification for publisher mutations.
 * When REQUIRE_REQUEST_SIGNATURE is false (default), this middleware is a no-op.
 *
 * Expects X-Timestamp (unix seconds), X-Signature (hex HMAC), and optional X-Nonce headers.
 * The API key (x-api-key) is the HMAC secret.
 */
export const requestSignatureAuth = createRequestSignatureAuth();
