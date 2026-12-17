import cors, { type CorsOptions } from "cors";
import { config } from "./config.js";
import {
  CorsOriginError,
  isLocalhostOrigin,
  isOriginAllowed,
  normalizeOrigin,
  parseAllowedOrigins,
  validateAllowedOrigins,
} from "./lib/corsConfig.js";

export {
  CorsOriginError,
  isLocalhostOrigin,
  isOriginAllowed,
  normalizeOrigin,
  parseAllowedOrigins,
  validateAllowedOrigins,
};

/** Headers clients may send for x402 payment retries and API auth. */
export const X402_ALLOWED_HEADERS = [
  "Content-Type",
  "Authorization",
  "x-api-key",
  "x-timestamp",
  "x-signature",
  "Idempotency-Key",
  "x-request-id",
  "PAYMENT-SIGNATURE",
  "X-Payment",
] as const;

/** Headers the server exposes for x402 flows and payment receipts. */
export const X402_EXPOSED_HEADERS = [
  "PAYMENT-REQUIRED",
  "PAYMENT-RESPONSE",
  "X-PAYMENT-RESPONSE",
  "x-request-id",
  "X-Payment-Id",
  "X-Payment-Amount",
  "X-Payment-Recipient",
] as const;

export interface CreateCorsOptionsInput {
  nodeEnv?: string;
  allowedOrigins?: string;
  webAppUrl?: string;
  credentials?: boolean;
}

export function createCorsOptions(overrides: CreateCorsOptionsInput = {}): CorsOptions {
  const nodeEnv = overrides.nodeEnv ?? config.NODE_ENV;
  const rawAllowedOrigins =
    overrides.allowedOrigins !== undefined ? overrides.allowedOrigins : config.ALLOWED_ORIGINS;
  const webAppUrl = overrides.webAppUrl ?? config.WEB_APP_URL;
  const credentials = overrides.credentials ?? true;

  const isProduction = nodeEnv === "production";
  const isDevelopment = nodeEnv === "development";
  const hasExplicitAllowlist = Boolean(rawAllowedOrigins?.trim());

  const parsedOrigins = parseAllowedOrigins(rawAllowedOrigins, webAppUrl);
  const allowedOriginSet = validateAllowedOrigins(parsedOrigins, {
    isProduction,
    credentials,
  });

  return {
    origin: (origin, callback) => {
      // Non-browser clients (curl, server-side fetch) omit the Origin header.
      if (!origin) {
        callback(null, true);
        return;
      }

      if (isOriginAllowed(origin, allowedOriginSet)) {
        callback(null, true);
        return;
      }

      // In local development without an explicit ALLOWED_ORIGINS list, allow
      // loopback dev servers (localhost / 127.0.0.1) without reflecting arbitrary origins.
      if (isDevelopment && !hasExplicitAllowlist && isLocalhostOrigin(origin)) {
        callback(null, true);
        return;
      }

      callback(new CorsOriginError(origin));
    },
    credentials,
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: [...X402_ALLOWED_HEADERS],
    exposedHeaders: [...X402_EXPOSED_HEADERS],
  };
}

export function corsMiddleware(overrides?: CreateCorsOptionsInput) {
  return cors(createCorsOptions(overrides));
}
