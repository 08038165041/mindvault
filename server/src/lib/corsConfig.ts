export class CorsOriginError extends Error {
  public readonly status = 403;
  public readonly origin: string;

  constructor(origin: string) {
    super(`Origin ${origin} is not allowed by CORS`);
    this.name = "CorsOriginError";
    this.origin = origin;
  }
}

export interface NormalizeOriginOptions {
  /** Allow a single trailing slash when parsing env config values. */
  allowTrailingSlash?: boolean;
}

/**
 * Strictly validates and normalizes an HTTP(S) origin string.
 * Rejects wildcards, non-HTTP(S) schemes, credentials/userinfo, paths,
 * query strings, fragments, and the literal "null" origin.
 */
export function normalizeOrigin(
  raw: string,
  options: NormalizeOriginOptions = {},
): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === "null") {
    return null;
  }
  if (trimmed.includes("*")) {
    return null;
  }

  const candidate = options.allowTrailingSlash ? trimmed.replace(/\/+$/, "") : trimmed;
  if (!candidate) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }

  if (parsed.username !== "" || parsed.password !== "") {
    return null;
  }

  if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") {
    return null;
  }

  // Exact structural match against canonical origin (prevents trailing slashes,
  // path suffixes, or default-port obfuscation on incoming Origin headers).
  const canonical = parsed.origin;
  if (candidate.toLowerCase() !== canonical.toLowerCase()) {
    return null;
  }

  return canonical;
}

export function parseAllowedOrigins(raw: string | undefined, fallback: string): string[] {
  if (raw?.trim()) {
    return raw
      .split(",")
      .map((origin) => origin.trim())
      .filter(Boolean);
  }
  return [fallback];
}

export interface ValidateCorsOriginsOptions {
  isProduction: boolean;
  credentials: boolean;
}

/**
 * Validates configured CORS origins and returns a Set of normalized exact origins.
 * Rejects wildcard origins combined with credentials, and in production rejects
 * any malformed, empty, or wildcard origin entries.
 */
export function validateAllowedOrigins(
  origins: string[],
  options: ValidateCorsOriginsOptions,
): Set<string> {
  const normalized = new Set<string>();

  for (const rawEntry of origins) {
    const entry = rawEntry.trim();
    if (!entry) {
      continue;
    }

    if (entry === "*" || entry.includes("*")) {
      if (options.credentials || options.isProduction) {
        throw new Error(
          `Invalid CORS configuration: wildcard origin "${entry}" cannot be combined with credentials${options.isProduction ? " in production" : ""}`,
        );
      }
      continue;
    }

    const validOrigin = normalizeOrigin(entry, { allowTrailingSlash: true });
    if (!validOrigin) {
      throw new Error(`Invalid CORS configuration: malformed origin "${entry}"`);
    }

    normalized.add(validOrigin);
  }

  if (options.isProduction && normalized.size === 0) {
    throw new Error(
      "Invalid CORS configuration: at least one valid origin is required in production",
    );
  }

  return normalized;
}

/**
 * Checks whether an incoming HTTP Origin header exactly matches one of the
 * normalized allowed origins.
 */
export function isOriginAllowed(
  origin: string,
  allowedOrigins: ReadonlySet<string>,
): boolean {
  const normalized = normalizeOrigin(origin, { allowTrailingSlash: false });
  if (!normalized) {
    return false;
  }
  return allowedOrigins.has(normalized);
}

/**
 * Checks whether an origin is a loopback development origin (http://localhost:* or http://127.0.0.1:*).
 */
export function isLocalhostOrigin(origin: string): boolean {
  const normalized = normalizeOrigin(origin, { allowTrailingSlash: false });
  if (!normalized) {
    return false;
  }
  const parsed = new URL(normalized);
  return (
    parsed.protocol === "http:" &&
    (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
  );
}
