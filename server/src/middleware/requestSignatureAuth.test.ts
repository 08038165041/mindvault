import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Request, Response, NextFunction } from "express";

vi.mock("../config.js", () => ({
  config: {
    REQUIRE_REQUEST_SIGNATURE: true,
    SIGNATURE_MAX_SKEW_MS: 300_000,
  },
}));

import {
  createReplayNonceStore,
  createRequestSignatureAuth,
  requestSignatureAuth,
  resetReplayNonceStore,
} from "./requestSignatureAuth.js";
import {
  EMPTY_BODY_HASH,
  hashRequestBody,
  signPublisherRequest,
} from "../utils/requestSignature.js";

function mockResponse() {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  return res as unknown as Response & { statusCode: number; body: unknown };
}

describe("requestSignatureAuth", () => {
  const secret = "mv_test_secret";
  const baseEpochSec = 1_710_000_000;
  const timestamp = String(baseEpochSec);
  const path = "/resources/res-1/register";
  const rawBody = JSON.stringify({ signedXdr: "AAAA" });
  const bodyHash = hashRequestBody(rawBody);
  const signature = signPublisherRequest({
    secret,
    method: "POST",
    path,
    timestamp,
    bodyHash,
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(baseEpochSec * 1000));
    resetReplayNonceStore();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("accepts a valid signed request", () => {
    const req = {
      method: "POST",
      originalUrl: path,
      headers: {
        "x-api-key": secret,
        "x-timestamp": timestamp,
        "x-signature": signature,
      },
      rawBody: Buffer.from(rawBody, "utf8"),
    } as unknown as Request;
    const res = mockResponse();
    const next = vi.fn() as NextFunction;

    requestSignatureAuth(req, res, next);
    expect(next).toHaveBeenCalledOnce();
  });

  it("validates canonically sorted query parameters as part of the signed path", () => {
    const signedPath = `${path}?sort=created&page=1&tag=b&tag=a`;
    const querySignature = signPublisherRequest({
      secret,
      method: "POST",
      path: signedPath,
      timestamp,
      nonce: "nonce-query-1",
      bodyHash,
    });
    // Send query params in a different order — canonicalization must match
    const req = {
      method: "POST",
      originalUrl: `${path}?page=1&tag=a&sort=created&tag=b`,
      headers: {
        "x-api-key": secret,
        "x-timestamp": timestamp,
        "x-nonce": "nonce-query-1",
        "x-signature": querySignature,
      },
      rawBody: Buffer.from(rawBody, "utf8"),
    } as unknown as Request;
    const res = mockResponse();
    const next = vi.fn() as NextFunction;

    requestSignatureAuth(req, res, next);
    expect(next).toHaveBeenCalledOnce();
  });

  it("rejects a request whose query changes after signing", () => {
    const signedPath = `${path}?page=1&sort=created`;
    const querySignature = signPublisherRequest({
      secret,
      method: "POST",
      path: signedPath,
      timestamp,
      nonce: "nonce-query-tamper",
      bodyHash,
    });
    const req = {
      method: "POST",
      originalUrl: `${path}?page=2&sort=created`,
      headers: {
        "x-api-key": secret,
        "x-timestamp": timestamp,
        "x-nonce": "nonce-query-tamper",
        "x-signature": querySignature,
      },
      rawBody: Buffer.from(rawBody, "utf8"),
    } as unknown as Request;
    const res = mockResponse();
    const next = vi.fn() as NextFunction;

    requestSignatureAuth(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(401);
    expect(res.body).toEqual({ error: "Invalid request signature" });
  });

  it("rejects a stale timestamp and enforces exact clock-skew boundaries", () => {
    // Exact +300s boundary is allowed
    vi.setSystemTime(new Date(baseEpochSec * 1000 + 300_000));
    const boundaryNonce = "nonce-boundary-ok";
    const boundarySig = signPublisherRequest({
      secret,
      method: "POST",
      path,
      timestamp,
      nonce: boundaryNonce,
      bodyHash,
    });
    const boundaryReq = {
      method: "POST",
      originalUrl: path,
      headers: {
        "x-api-key": secret,
        "x-timestamp": timestamp,
        "x-nonce": boundaryNonce,
        "x-signature": boundarySig,
      },
      rawBody: Buffer.from(rawBody, "utf8"),
    } as unknown as Request;
    const boundaryRes = mockResponse();
    const boundaryNext = vi.fn() as NextFunction;

    requestSignatureAuth(boundaryReq, boundaryRes, boundaryNext);
    expect(boundaryNext).toHaveBeenCalledOnce();

    // 1ms past the +300s boundary is rejected
    vi.setSystemTime(new Date(baseEpochSec * 1000 + 300_001));
    const pastReq = {
      method: "POST",
      originalUrl: path,
      headers: {
        "x-api-key": secret,
        "x-timestamp": timestamp,
        "x-signature": signature,
      },
      rawBody: Buffer.from(rawBody, "utf8"),
    } as unknown as Request;
    const pastRes = mockResponse();
    const pastNext = vi.fn() as NextFunction;

    requestSignatureAuth(pastReq, pastRes, pastNext);
    expect(pastNext).not.toHaveBeenCalled();
    expect(pastRes.statusCode).toBe(401);
    expect(pastRes.body).toEqual({ error: "Request timestamp outside allowed window" });

    // 1ms before the -300s future boundary is also rejected
    vi.setSystemTime(new Date(baseEpochSec * 1000 - 300_001));
    const futureRes = mockResponse();
    const futureNext = vi.fn() as NextFunction;

    requestSignatureAuth(pastReq, futureRes, futureNext);
    expect(futureNext).not.toHaveBeenCalled();
    expect(futureRes.statusCode).toBe(401);
    expect(futureRes.body).toEqual({ error: "Request timestamp outside allowed window" });
  });

  it("rejects a tampered body including subtle raw byte changes", () => {
    const req = {
      method: "POST",
      originalUrl: path,
      headers: {
        "x-api-key": secret,
        "x-timestamp": timestamp,
        "x-signature": signature,
      },
      rawBody: Buffer.from(JSON.stringify({ signedXdr: "BBBB" }), "utf8"),
    } as unknown as Request;
    const res = mockResponse();
    const next = vi.fn() as NextFunction;

    requestSignatureAuth(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(401);
    expect(res.body).toEqual({ error: "Invalid request signature" });

    // Even adding a single trailing space byte invalidates the body SHA-256
    const whitespaceReq = {
      method: "POST",
      originalUrl: path,
      headers: {
        "x-api-key": secret,
        "x-timestamp": timestamp,
        "x-signature": signature,
      },
      rawBody: Buffer.from(`${rawBody} `, "utf8"),
    } as unknown as Request;
    const wsRes = mockResponse();
    const wsNext = vi.fn() as NextFunction;

    requestSignatureAuth(whitespaceReq, wsRes, wsNext);
    expect(wsNext).not.toHaveBeenCalled();
    expect(wsRes.statusCode).toBe(401);
    expect(wsRes.body).toEqual({ error: "Invalid request signature" });
  });

  it("accepts DELETE with empty body hash", () => {
    const deletePath = "/resources/res-1";
    const deleteSignature = signPublisherRequest({
      secret,
      method: "DELETE",
      path: deletePath,
      timestamp,
      bodyHash: EMPTY_BODY_HASH,
    });
    const req = {
      method: "DELETE",
      originalUrl: deletePath,
      headers: {
        "x-api-key": secret,
        "x-timestamp": timestamp,
        "x-signature": deleteSignature,
      },
    } as unknown as Request;
    const res = mockResponse();
    const next = vi.fn() as NextFunction;

    requestSignatureAuth(req, res, next);
    expect(next).toHaveBeenCalledOnce();
  });

  describe("replay protection", () => {
    it("rejects replaying a valid signed request with X-Nonce with 401 replay_detected", () => {
      const nonce = "550e8400-e29b-41d4-a716-446655440000";
      const nonceSig = signPublisherRequest({
        secret,
        method: "POST",
        path,
        timestamp,
        nonce,
        bodyHash,
      });

      const makeReq = () =>
        ({
          method: "POST",
          originalUrl: path,
          headers: {
            "x-api-key": secret,
            "x-timestamp": timestamp,
            "x-nonce": nonce,
            "x-signature": nonceSig,
          },
          rawBody: Buffer.from(rawBody, "utf8"),
        }) as unknown as Request;

      // First request succeeds
      const res1 = mockResponse();
      const next1 = vi.fn() as NextFunction;
      requestSignatureAuth(makeReq(), res1, next1);
      expect(next1).toHaveBeenCalledOnce();

      // Immediate replay is rejected with 401 replay_detected
      const res2 = mockResponse();
      const next2 = vi.fn() as NextFunction;
      requestSignatureAuth(makeReq(), res2, next2);
      expect(next2).not.toHaveBeenCalled();
      expect(res2.statusCode).toBe(401);
      expect(res2.body).toMatchObject({ error: "replay_detected" });
    });

    it("rejects replaying a legacy signed request without X-Nonce within the skew window", () => {
      const makeReq = () =>
        ({
          method: "POST",
          originalUrl: path,
          headers: {
            "x-api-key": secret,
            "x-timestamp": timestamp,
            "x-signature": signature,
          },
          rawBody: Buffer.from(rawBody, "utf8"),
        }) as unknown as Request;

      const res1 = mockResponse();
      const next1 = vi.fn() as NextFunction;
      requestSignatureAuth(makeReq(), res1, next1);
      expect(next1).toHaveBeenCalledOnce();

      // Replay 10 seconds later is still inside the 5-minute window and must be rejected
      vi.setSystemTime(new Date(baseEpochSec * 1000 + 10_000));
      const res2 = mockResponse();
      const next2 = vi.fn() as NextFunction;
      requestSignatureAuth(makeReq(), res2, next2);
      expect(next2).not.toHaveBeenCalled();
      expect(res2.statusCode).toBe(401);
      expect(res2.body).toMatchObject({ error: "replay_detected" });
    });

    it("rejects reusing the same (signer, nonce) even for a different validly signed request", () => {
      const nonce = "shared-nonce-same-signer";
      const sig1 = signPublisherRequest({
        secret,
        method: "POST",
        path,
        timestamp,
        nonce,
        bodyHash,
      });
      const body2 = JSON.stringify({ signedXdr: "CCCC" });
      const sig2 = signPublisherRequest({
        secret,
        method: "POST",
        path,
        timestamp,
        nonce,
        bodyHash: hashRequestBody(body2),
      });

      const res1 = mockResponse();
      const next1 = vi.fn() as NextFunction;
      requestSignatureAuth(
        {
          method: "POST",
          originalUrl: path,
          headers: {
            "x-api-key": secret,
            "x-timestamp": timestamp,
            "x-nonce": nonce,
            "x-signature": sig1,
          },
          rawBody: Buffer.from(rawBody, "utf8"),
        } as unknown as Request,
        res1,
        next1,
      );
      expect(next1).toHaveBeenCalledOnce();

      const res2 = mockResponse();
      const next2 = vi.fn() as NextFunction;
      requestSignatureAuth(
        {
          method: "POST",
          originalUrl: path,
          headers: {
            "x-api-key": secret,
            "x-timestamp": timestamp,
            "x-nonce": nonce,
            "x-signature": sig2,
          },
          rawBody: Buffer.from(body2, "utf8"),
        } as unknown as Request,
        res2,
        next2,
      );
      expect(next2).not.toHaveBeenCalled();
      expect(res2.statusCode).toBe(401);
      expect(res2.body).toMatchObject({ error: "replay_detected" });
    });

    it("scopes nonces per signer so different signers may use the same nonce", () => {
      const nonce = "same-nonce-different-signers";
      const otherSecret = "mv_other_publisher_secret";

      const sigA = signPublisherRequest({
        secret,
        method: "POST",
        path,
        timestamp,
        nonce,
        bodyHash,
      });
      const sigB = signPublisherRequest({
        secret: otherSecret,
        method: "POST",
        path,
        timestamp,
        nonce,
        bodyHash,
      });

      const nextA = vi.fn() as NextFunction;
      requestSignatureAuth(
        {
          method: "POST",
          originalUrl: path,
          headers: {
            "x-api-key": secret,
            "x-timestamp": timestamp,
            "x-nonce": nonce,
            "x-signature": sigA,
          },
          rawBody: Buffer.from(rawBody, "utf8"),
        } as unknown as Request,
        mockResponse(),
        nextA,
      );
      expect(nextA).toHaveBeenCalledOnce();

      const nextB = vi.fn() as NextFunction;
      requestSignatureAuth(
        {
          method: "POST",
          originalUrl: path,
          headers: {
            "x-api-key": otherSecret,
            "x-timestamp": timestamp,
            "x-nonce": nonce,
            "x-signature": sigB,
          },
          rawBody: Buffer.from(rawBody, "utf8"),
        } as unknown as Request,
        mockResponse(),
        nextB,
      );
      expect(nextB).toHaveBeenCalledOnce();
    });

    it("blocks replay across the full clock-skew window including future-skewed timestamps", () => {
      let currentNowMs = baseEpochSec * 1000;
      const store = createReplayNonceStore({ now: () => currentNowMs });
      const middleware = createRequestSignatureAuth({
        replayStore: store,
        now: () => currentNowMs,
      });

      // Request signed with a timestamp +299s in the future (valid within 300s skew)
      const futureTs = String(baseEpochSec + 299);
      const nonce = "nonce-future-skew";
      const futureSig = signPublisherRequest({
        secret,
        method: "POST",
        path,
        timestamp: futureTs,
        nonce,
        bodyHash,
      });

      const makeReq = () =>
        ({
          method: "POST",
          originalUrl: path,
          headers: {
            "x-api-key": secret,
            "x-timestamp": futureTs,
            "x-nonce": nonce,
            "x-signature": futureSig,
          },
          rawBody: Buffer.from(rawBody, "utf8"),
        }) as unknown as Request;

      // Initial call accepted
      const next1 = vi.fn() as NextFunction;
      middleware(makeReq(), mockResponse(), next1);
      expect(next1).toHaveBeenCalledOnce();

      // Advance 599s (still at exact +300s boundary of futureTs!) — must still be rejected as replay
      currentNowMs = (baseEpochSec + 299) * 1000 + 300_000;
      const res2 = mockResponse();
      const next2 = vi.fn() as NextFunction;
      middleware(makeReq(), res2, next2);
      expect(next2).not.toHaveBeenCalled();
      expect(res2.statusCode).toBe(401);
      expect(res2.body).toMatchObject({ error: "replay_detected" });

      // 1ms later, futureTs itself is outside the clock-skew window
      currentNowMs += 1;
      const res3 = mockResponse();
      const next3 = vi.fn() as NextFunction;
      middleware(makeReq(), res3, next3);
      expect(next3).not.toHaveBeenCalled();
      expect(res3.statusCode).toBe(401);
      expect(res3.body).toEqual({ error: "Request timestamp outside allowed window" });
    });

    it("allows a nonce again after the clock-skew window expires when re-signed with a fresh timestamp", () => {
      let currentNowMs = baseEpochSec * 1000;
      const store = createReplayNonceStore({ now: () => currentNowMs });
      const middleware = createRequestSignatureAuth({
        replayStore: store,
        now: () => currentNowMs,
      });

      const nonce = "nonce-expiring";
      const sig1 = signPublisherRequest({
        secret,
        method: "POST",
        path,
        timestamp,
        nonce,
        bodyHash,
      });

      const next1 = vi.fn() as NextFunction;
      middleware(
        {
          method: "POST",
          originalUrl: path,
          headers: {
            "x-api-key": secret,
            "x-timestamp": timestamp,
            "x-nonce": nonce,
            "x-signature": sig1,
          },
          rawBody: Buffer.from(rawBody, "utf8"),
        } as unknown as Request,
        mockResponse(),
        next1,
      );
      expect(next1).toHaveBeenCalledOnce();

      // Advance past the full skew window and send a freshly signed request
      currentNowMs = baseEpochSec * 1000 + 301_000;
      const freshTs = String(Math.floor(currentNowMs / 1000));
      const sig2 = signPublisherRequest({
        secret,
        method: "POST",
        path,
        timestamp: freshTs,
        nonce,
        bodyHash,
      });

      const next2 = vi.fn() as NextFunction;
      middleware(
        {
          method: "POST",
          originalUrl: path,
          headers: {
            "x-api-key": secret,
            "x-timestamp": freshTs,
            "x-nonce": nonce,
            "x-signature": sig2,
          },
          rawBody: Buffer.from(rawBody, "utf8"),
        } as unknown as Request,
        mockResponse(),
        next2,
      );
      expect(next2).toHaveBeenCalledOnce();
    });

    it("does not record an unauthenticated/invalid signature into the replay store", () => {
      const nonce = "nonce-no-poison";
      const validSig = signPublisherRequest({
        secret,
        method: "POST",
        path,
        timestamp,
        nonce,
        bodyHash,
      });

      // Attacker sends a forged signature with the same nonce first
      const badRes = mockResponse();
      const badNext = vi.fn() as NextFunction;
      requestSignatureAuth(
        {
          method: "POST",
          originalUrl: path,
          headers: {
            "x-api-key": secret,
            "x-timestamp": timestamp,
            "x-nonce": nonce,
            "x-signature": "0".repeat(64),
          },
          rawBody: Buffer.from(rawBody, "utf8"),
        } as unknown as Request,
        badRes,
        badNext,
      );
      expect(badNext).not.toHaveBeenCalled();
      expect(badRes.statusCode).toBe(401);
      expect(badRes.body).toEqual({ error: "Invalid request signature" });

      // Legitimate client request with the same nonce still succeeds
      const okRes = mockResponse();
      const okNext = vi.fn() as NextFunction;
      requestSignatureAuth(
        {
          method: "POST",
          originalUrl: path,
          headers: {
            "x-api-key": secret,
            "x-timestamp": timestamp,
            "x-nonce": nonce,
            "x-signature": validSig,
          },
          rawBody: Buffer.from(rawBody, "utf8"),
        } as unknown as Request,
        okRes,
        okNext,
      );
      expect(okNext).toHaveBeenCalledOnce();
    });
  });

  describe("header validation", () => {
    it("rejects non-numeric X-Timestamp or malformed X-Nonce headers", () => {
      const badTsRes = mockResponse();
      const badTsNext = vi.fn() as NextFunction;
      requestSignatureAuth(
        {
          method: "POST",
          originalUrl: path,
          headers: {
            "x-api-key": secret,
            "x-timestamp": `${timestamp}\nevil`,
            "x-signature": signature,
          },
          rawBody: Buffer.from(rawBody, "utf8"),
        } as unknown as Request,
        badTsRes,
        badTsNext,
      );
      expect(badTsNext).not.toHaveBeenCalled();
      expect(badTsRes.statusCode).toBe(401);
      expect(badTsRes.body).toEqual({ error: "Invalid X-Timestamp header" });

      const badNonceRes = mockResponse();
      const badNonceNext = vi.fn() as NextFunction;
      requestSignatureAuth(
        {
          method: "POST",
          originalUrl: path,
          headers: {
            "x-api-key": secret,
            "x-timestamp": timestamp,
            "x-nonce": "bad\nnonce",
            "x-signature": signature,
          },
          rawBody: Buffer.from(rawBody, "utf8"),
        } as unknown as Request,
        badNonceRes,
        badNonceNext,
      );
      expect(badNonceNext).not.toHaveBeenCalled();
      expect(badNonceRes.statusCode).toBe(401);
      expect(badNonceRes.body).toEqual({ error: "Invalid X-Nonce header" });
    });
  });
});

describe("requestSignatureAuth disabled", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("is a no-op when REQUIRE_REQUEST_SIGNATURE is false", async () => {
    vi.doMock("../config.js", () => ({
      config: {
        REQUIRE_REQUEST_SIGNATURE: false,
        SIGNATURE_MAX_SKEW_MS: 300_000,
      },
    }));
    const { requestSignatureAuth: disabledAuth } = await import("./requestSignatureAuth.js");
    const req = { method: "POST", originalUrl: "/resources", headers: {} } as unknown as Request;
    const res = mockResponse();
    const next = vi.fn() as NextFunction;

    disabledAuth(req, res, next);
    expect(next).toHaveBeenCalledOnce();
  });
});
