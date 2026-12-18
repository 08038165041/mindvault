import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  EMPTY_BODY_HASH,
  buildCanonicalString,
  canonicalizeQueryString,
  canonicalizeRequestPath,
  getRequestPath,
  hashMultipartBody,
  hashRequestBody,
  isTimestampWithinSkew,
  signPublisherRequest,
  timingSafeEqualBuffers,
  timingSafeEqualHex,
  verifyRequestSignature,
} from "./requestSignature.js";

describe("requestSignature", () => {
  const secret = "mv_test_secret_key";
  const timestamp = "1710000000";
  const path = "/resources/abc/register";
  const body = JSON.stringify({ signedXdr: "AAAA..." });
  const bodyHash = hashRequestBody(body);

  it("uses the known empty-body hash", () => {
    expect(EMPTY_BODY_HASH).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
  });

  describe("query canonicalization", () => {
    it("sorts query parameters deterministically by key and value", () => {
      expect(canonicalizeQueryString("sort=created&page=1")).toBe("page=1&sort=created");
      expect(canonicalizeQueryString("?z=1&a=2&m=3")).toBe("a=2&m=3&z=1");
      expect(canonicalizeQueryString("tag=zeta&tag=alpha&a=1")).toBe(
        "a=1&tag=alpha&tag=zeta",
      );
      expect(canonicalizeQueryString("")).toBe("");
      expect(canonicalizeQueryString("?")).toBe("");
    });

    it("normalizes path, strips fragments, and sorts query strings", () => {
      expect(canonicalizeRequestPath("/resources/abc?sort=created&page=1#frag")).toBe(
        "/resources/abc?page=1&sort=created",
      );
      expect(canonicalizeRequestPath("/resources/abc?")).toBe("/resources/abc");
      expect(canonicalizeRequestPath("/resources/abc#section")).toBe("/resources/abc");
      expect(getRequestPath("/resources/abc?b=2&a=1")).toBe("/resources/abc?a=1&b=2");
    });

    it("produces identical signatures for reordered query parameters", () => {
      const sigA = signPublisherRequest({
        secret,
        method: "POST",
        path: `${path}?sort=created&page=1&tag=b&tag=a`,
        timestamp,
        nonce: "nonce-1",
        bodyHash,
      });

      expect(
        verifyRequestSignature({
          secret,
          method: "POST",
          path: `${path}?tag=a&page=1&tag=b&sort=created`,
          timestamp,
          nonce: "nonce-1",
          bodyHash,
          signature: sigA,
        }),
      ).toBe(true);
    });

    it("invalidates signature when query parameters are modified, added, or removed", () => {
      const sig = signPublisherRequest({
        secret,
        method: "POST",
        path: `${path}?page=1&sort=created`,
        timestamp,
        nonce: "nonce-q",
        bodyHash,
      });

      expect(
        verifyRequestSignature({
          secret,
          method: "POST",
          path: `${path}?page=2&sort=created`,
          timestamp,
          nonce: "nonce-q",
          bodyHash,
          signature: sig,
        }),
      ).toBe(false);

      expect(
        verifyRequestSignature({
          secret,
          method: "POST",
          path: `${path}?page=1&sort=created&extra=true`,
          timestamp,
          nonce: "nonce-q",
          bodyHash,
          signature: sig,
        }),
      ).toBe(false);

      expect(
        verifyRequestSignature({
          secret,
          method: "POST",
          path: `${path}?page=1`,
          timestamp,
          nonce: "nonce-q",
          bodyHash,
          signature: sig,
        }),
      ).toBe(false);
    });
  });

  it("builds a canonical string with optional nonce and idempotency key", () => {
    expect(
      buildCanonicalString({
        method: "post",
        path,
        timestamp,
        bodyHash,
      }),
    ).toBe(`POST\n${path}\n${timestamp}\n${bodyHash}`);

    expect(
      buildCanonicalString({
        method: "POST",
        path: `${path}?b=2&a=1`,
        timestamp,
        nonce: "nonce-abc",
        bodyHash,
      }),
    ).toBe(`POST\n${path}?a=1&b=2\n${timestamp}\nnonce-abc\n${bodyHash}`);

    expect(
      buildCanonicalString({
        method: "POST",
        path,
        timestamp,
        bodyHash,
        idempotencyKey: "idem-1",
      }),
    ).toBe(`POST\n${path}\n${timestamp}\n${bodyHash}\nidem-1`);

    expect(
      buildCanonicalString({
        method: "POST",
        path,
        timestamp,
        nonce: "nonce-abc",
        bodyHash,
        idempotencyKey: "idem-1",
      }),
    ).toBe(`POST\n${path}\n${timestamp}\nnonce-abc\n${bodyHash}\nidem-1`);
  });

  it("signs and verifies a JSON mutation with and without nonce", () => {
    const signature = signPublisherRequest({
      secret,
      method: "POST",
      path,
      timestamp,
      bodyHash,
    });

    expect(
      verifyRequestSignature({
        secret,
        method: "POST",
        path,
        timestamp,
        bodyHash,
        signature,
      }),
    ).toBe(true);

    const nonceSig = signPublisherRequest({
      secret,
      method: "POST",
      path,
      timestamp,
      nonce: "n-12345",
      bodyHash,
    });

    expect(
      verifyRequestSignature({
        secret,
        method: "POST",
        path,
        timestamp,
        nonce: "n-12345",
        bodyHash,
        signature: nonceSig,
      }),
    ).toBe(true);

    // Stripping or modifying the nonce invalidates the signature
    expect(
      verifyRequestSignature({
        secret,
        method: "POST",
        path,
        timestamp,
        bodyHash,
        signature: nonceSig,
      }),
    ).toBe(false);
    expect(
      verifyRequestSignature({
        secret,
        method: "POST",
        path,
        timestamp,
        nonce: "n-99999",
        bodyHash,
        signature: nonceSig,
      }),
    ).toBe(false);
  });

  it("rejects a tampered signature or modified body bytes", () => {
    const signature = signPublisherRequest({
      secret,
      method: "POST",
      path,
      timestamp,
      bodyHash,
    });

    expect(
      verifyRequestSignature({
        secret,
        method: "POST",
        path: "/resources/other/register",
        timestamp,
        bodyHash,
        signature,
      }),
    ).toBe(false);

    // Subtle body byte change (extra whitespace) invalidates the digest
    const modifiedBodyHash = hashRequestBody(`${body} `);
    expect(
      verifyRequestSignature({
        secret,
        method: "POST",
        path,
        timestamp,
        bodyHash: modifiedBodyHash,
        signature,
      }),
    ).toBe(false);
  });

  describe("timingSafeEqualBuffers / timingSafeEqualHex", () => {
    it("matches equal buffers and rejects unequal or length-mismatched buffers", () => {
      const a = Buffer.from("0123456789abcdef0123456789abcdef", "utf8");
      const b = Buffer.from("0123456789abcdef0123456789abcdef", "utf8");
      const c = Buffer.from("0123456789abcdef0123456789abcde0", "utf8");
      const short = Buffer.from("0123", "utf8");

      expect(timingSafeEqualBuffers(a, b)).toBe(true);
      expect(timingSafeEqualBuffers(a, c)).toBe(false);
      expect(timingSafeEqualBuffers(a, short)).toBe(false);
    });

    it("compares 64-char hex digests safely and rejects malformed hex or wrong lengths", () => {
      const valid = signPublisherRequest({
        secret,
        method: "POST",
        path,
        timestamp,
        bodyHash,
      });

      expect(timingSafeEqualHex(valid, valid)).toBe(true);
      expect(timingSafeEqualHex(valid, valid.toUpperCase())).toBe(true);

      // Flip last hex character
      const flippedLast = valid.slice(0, 63) + (valid[63] === "0" ? "1" : "0");
      expect(timingSafeEqualHex(valid, flippedLast)).toBe(false);

      // Length mismatch
      expect(timingSafeEqualHex(valid, valid.slice(0, 62))).toBe(false);
      expect(timingSafeEqualHex(valid, `${valid}00`)).toBe(false);
      expect(timingSafeEqualHex(valid, "")).toBe(false);

      // 64-char non-hex payload (prevents Buffer.from("hex") silent truncation)
      expect(timingSafeEqualHex(valid, "z".repeat(64))).toBe(false);
      expect(timingSafeEqualHex("g".repeat(64), "g".repeat(64))).toBe(false);
      expect(timingSafeEqualHex(valid, `${valid.slice(0, 62)}zz`)).toBe(false);
    });
  });

  it("hashes multipart fields in sorted order with file digest", () => {
    const withoutFile = hashMultipartBody({ price: "1.00", title: "Doc" });
    const withFile = hashMultipartBody(
      { price: "1.00", title: "Doc" },
      { buffer: Buffer.from("hello") },
    );
    expect(withoutFile).not.toBe(withFile);
    expect(withoutFile).toMatch(/^[0-9a-f]{64}$/);
  });

  describe("isTimestampWithinSkew", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2024-03-10T12:00:00Z"));
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("accepts timestamps within the window and at exact +/- skew boundaries", () => {
      const now = Date.now();
      const ts = Math.floor(now / 1000);
      expect(isTimestampWithinSkew(ts, now, 300_000)).toBe(true);
      expect(isTimestampWithinSkew(ts - 300, now, 300_000)).toBe(true);
      expect(isTimestampWithinSkew(ts + 300, now, 300_000)).toBe(true);
    });

    it("rejects timestamps just outside the +/- skew boundaries", () => {
      const now = Date.now();
      const ts = Math.floor(now / 1000);
      expect(isTimestampWithinSkew(ts - 301, now, 300_000)).toBe(false);
      expect(isTimestampWithinSkew(ts + 301, now, 300_000)).toBe(false);
      expect(isTimestampWithinSkew(ts, now + 300_001, 300_000)).toBe(false);
      expect(isTimestampWithinSkew(ts, now - 300_001, 300_000)).toBe(false);
    });

    it("rejects stale timestamps and non-finite or negative skew inputs", () => {
      const now = Date.now();
      const ts = Math.floor((now - 600_000) / 1000);
      expect(isTimestampWithinSkew(ts, now, 300_000)).toBe(false);
      expect(isTimestampWithinSkew(Number.NaN, now, 300_000)).toBe(false);
      expect(isTimestampWithinSkew(Number.POSITIVE_INFINITY, now, 300_000)).toBe(false);
      expect(isTimestampWithinSkew(Math.floor(now / 1000), now, -1)).toBe(false);
    });
  });
});
