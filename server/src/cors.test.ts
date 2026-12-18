import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";
import {
  CorsOriginError,
  isOriginAllowed,
  normalizeOrigin,
  parseAllowedOrigins,
  validateAllowedOrigins,
  X402_ALLOWED_HEADERS,
  X402_EXPOSED_HEADERS,
} from "./cors.js";

vi.mock("./config.js", () => ({
  config: {
    NODE_ENV: "production",
    WEB_APP_URL: "https://app.example.com",
    ALLOWED_ORIGINS: undefined,
  },
}));

describe("parseAllowedOrigins", () => {
  it("splits a comma-separated list", () => {
    expect(
      parseAllowedOrigins("https://app.example.com, http://localhost:5173", "fallback"),
    ).toEqual(["https://app.example.com", "http://localhost:5173"]);
  });

  it("falls back when unset or blank", () => {
    expect(parseAllowedOrigins(undefined, "https://app.example.com")).toEqual([
      "https://app.example.com",
    ]);
    expect(parseAllowedOrigins("  ", "https://app.example.com")).toEqual([
      "https://app.example.com",
    ]);
  });
});

describe("normalizeOrigin & isOriginAllowed", () => {
  it("accepts exact HTTP/HTTPS origins and rejects malformed/spoofed values", () => {
    expect(normalizeOrigin("https://allowed.com")).toBe("https://allowed.com");
    expect(normalizeOrigin("https://allowed.com/", { allowTrailingSlash: true })).toBe(
      "https://allowed.com",
    );
    expect(normalizeOrigin("https://allowed.com/", { allowTrailingSlash: false })).toBeNull();
    expect(normalizeOrigin("https://allowed.com/path")).toBeNull();
    expect(normalizeOrigin("https://allowed.com?query=1")).toBeNull();
    expect(normalizeOrigin("https://user:pass@allowed.com")).toBeNull();
    expect(normalizeOrigin("null")).toBeNull();
    expect(normalizeOrigin("javascript:alert(1)")).toBeNull();
    expect(normalizeOrigin("*")).toBeNull();
  });

  it("rejects prefix, suffix, subdomain, scheme, and port spoofing", () => {
    const allowed = new Set(["https://allowed.com"]);
    expect(isOriginAllowed("https://allowed.com", allowed)).toBe(true);
    expect(isOriginAllowed("https://allowed.com.evil.com", allowed)).toBe(false);
    expect(isOriginAllowed("https://sub.allowed.com", allowed)).toBe(false);
    expect(isOriginAllowed("https://evilallowed.com", allowed)).toBe(false);
    expect(isOriginAllowed("http://allowed.com", allowed)).toBe(false);
    expect(isOriginAllowed("https://allowed.com:8443", allowed)).toBe(false);
    expect(isOriginAllowed("https://allowed.com/evil", allowed)).toBe(false);
    expect(isOriginAllowed("https://allowed.com@evil.com", allowed)).toBe(false);
    expect(isOriginAllowed("null", allowed)).toBe(false);
  });
});

describe("validateAllowedOrigins", () => {
  it("rejects wildcard origins when combined with credentials in production", () => {
    expect(() =>
      validateAllowedOrigins(["*"], { isProduction: true, credentials: true }),
    ).toThrow(/wildcard origin/i);

    expect(() =>
      validateAllowedOrigins(["https://*.example.com"], {
        isProduction: true,
        credentials: true,
      }),
    ).toThrow(/wildcard origin/i);
  });

  it("rejects wildcard origins combined with credentials even outside production", () => {
    expect(() =>
      validateAllowedOrigins(["*"], { isProduction: false, credentials: true }),
    ).toThrow(/wildcard origin/i);
  });

  it("rejects malformed origin entries and empty production lists", () => {
    expect(() =>
      validateAllowedOrigins(["not-a-url"], { isProduction: true, credentials: true }),
    ).toThrow(/malformed origin/i);

    expect(() =>
      validateAllowedOrigins(["  "], { isProduction: true, credentials: true }),
    ).toThrow(/at least one valid origin/i);
  });
});

describe("createCorsOptions", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("uses explicit x402 headers in production", async () => {
    const { createCorsOptions } = await import("./cors.js");
    const options = createCorsOptions();
    expect(options.allowedHeaders).toEqual([...X402_ALLOWED_HEADERS]);
    expect(options.exposedHeaders).toEqual([...X402_EXPOSED_HEADERS]);
  });

  it("rejects unlisted and spoofed origins in production", async () => {
    const { createCorsOptions } = await import("./cors.js");
    const options = createCorsOptions({
      nodeEnv: "production",
      allowedOrigins: "https://allowed.com",
    });
    const originCheck = options.origin as (
      origin: string | undefined,
      callback: (err: Error | null, allow?: boolean) => void,
    ) => void;

    await new Promise<void>((resolve) => {
      originCheck("https://allowed.com", (err, allow) => {
        expect(err).toBeNull();
        expect(allow).toBe(true);
        resolve();
      });
    });

    await new Promise<void>((resolve) => {
      originCheck(undefined, (err, allow) => {
        expect(err).toBeNull();
        expect(allow).toBe(true);
        resolve();
      });
    });

    for (const spoofed of [
      "https://allowed.com.evil.com",
      "https://evil.example.com",
      "https://sub.allowed.com",
      "http://allowed.com",
      "null",
    ]) {
      await new Promise<void>((resolve) => {
        originCheck(spoofed, (err) => {
          expect(err).toBeInstanceOf(Error);
          expect(err).toBeInstanceOf(CorsOriginError);
          resolve();
        });
      });
    }
  });

  it("throws when wildcard origin is configured in production with credentials", async () => {
    const { createCorsOptions } = await import("./cors.js");
    expect(() =>
      createCorsOptions({
        nodeEnv: "production",
        allowedOrigins: "*",
        credentials: true,
      }),
    ).toThrow(/wildcard origin/i);
  });
});

describe("corsMiddleware integration", () => {
  it("allows exact match origins and rejects spoofed origins without ACAO reflection", async () => {
    const { corsMiddleware } = await import("./cors.js");
    const app = express();
    app.use(
      corsMiddleware({
        nodeEnv: "production",
        allowedOrigins: "https://allowed.com, https://admin.allowed.com",
      }),
    );
    app.get("/api/ping", (_req, res) => res.json({ ok: true }));
    app.use(
      (
        err: Error,
        _req: express.Request,
        res: express.Response,
        _next: express.NextFunction,
      ) => {
        if (err instanceof CorsOriginError) {
          res.status(err.status).json({ error: err.message });
          return;
        }
        res.status(500).json({ error: "Internal server error" });
      },
    );

    const allowedRes = await request(app)
      .get("/api/ping")
      .set("Origin", "https://allowed.com");
    expect(allowedRes.status).toBe(200);
    expect(allowedRes.headers["access-control-allow-origin"]).toBe("https://allowed.com");
    expect(allowedRes.headers["access-control-allow-credentials"]).toBe("true");

    const spoofedRes = await request(app)
      .get("/api/ping")
      .set("Origin", "https://allowed.com.evil.com");
    expect(spoofedRes.status).toBe(403);
    expect(spoofedRes.headers["access-control-allow-origin"]).toBeUndefined();
  });
});
