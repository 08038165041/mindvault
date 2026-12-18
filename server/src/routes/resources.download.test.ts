import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";
import { Readable } from "node:stream";

const {
  mockStreamFile,
  mockGetResourceById,
  mockDbInsert,
  mockDbSelect,
  mockPaywallCalled,
  mockGetOnChainPrice,
} = vi.hoisted(() => ({
  mockStreamFile: vi.fn(),
  mockGetResourceById: vi.fn(),
  mockDbInsert: vi.fn(),
  mockDbSelect: vi.fn(),
  mockPaywallCalled: vi.fn(),
  mockGetOnChainPrice: vi.fn(),
}));

vi.mock("../config.js", () => ({
  config: {
    BASE_URL: "http://localhost:4021",
    MAX_FILE_SIZE_MB: 50,
    DOWNLOAD_TOKEN_SECRET: "unit-test-download-token-secret-1234",
    DOWNLOAD_TOKEN_TTL_SECONDS: 900,
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_SERVICE_KEY: "service-key",
    SUPABASE_STORAGE_BUCKET: "resources",
  },
}));

vi.mock("../services/resourceService.js", () => ({
  listCatalog: vi.fn(),
  countCatalog: vi.fn(),
  createFileResource: vi.fn(),
  createLinkResource: vi.fn(),
  getResourceMeta: vi.fn(),
  getVerificationDetails: vi.fn(),
  delistResource: vi.fn(),
  getResourceById: mockGetResourceById,
}));

vi.mock("../storage/supabaseStorage.js", () => ({
  downloadFile: vi.fn(),
  streamFile: mockStreamFile,
  StorageDownloadError: class StorageDownloadError extends Error {
    readonly status: number;
    constructor(message: string, status: number) {
      super(message);
      this.status = status;
    }
  },
}));

vi.mock("../db/client.js", () => ({
  db: {
    insert: mockDbInsert,
    select: mockDbSelect,
    update: vi.fn(),
  },
}));

vi.mock("../middleware/rateLimiters.js", () => ({
  publishIpRateLimit: (_req: unknown, _res: unknown, next: () => void) => next(),
  publishWalletRateLimit: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

vi.mock("../lib/idempotency.js", () => ({
  getIdempotencyStore: () => ({
    get: vi.fn(),
    set: vi.fn(),
    delete: vi.fn(),
  }),
  idempotencyCacheKey: vi.fn(),
}));

vi.mock("../services/registryClient.js", () => ({
  NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
  registryClient: {},
  setPrice: vi.fn(),
  transferOwnership: vi.fn(),
  buildRegisterTx: vi.fn(),
  submitSignedTx: vi.fn(),
  registryKeypair: { publicKey: () => "GTEST" },
  getResource: vi.fn(),
}));

vi.mock("@x402/express", () => ({
  paymentMiddleware: () => (_req: any, res: any, next: () => void) => {
    mockPaywallCalled();
    if (!_req.headers["x-payment"]) {
      res.status(402).json({ error: "Payment Required" });
      return;
    }
    next();
  },
}));

vi.mock("../lib/x402.js", () => ({
  network: "stellar:testnet",
  sharedX402ResourceServer: {},
}));

vi.mock("../lib/stellarRegistry.js", () => ({
  getOnChainPrice: mockGetOnChainPrice,
  normalizeUsdcPrice: (v: string) => `${Number(v).toFixed(7)}`,
}));

vi.mock("../lib/logger.js", () => ({
  getLogger: () => ({
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
  }),
}));

import resourceRouter from "./resources.js";
import {
  parseByteRange,
  formatContentRange,
  formatUnsatisfiableContentRange,
} from "../lib/httpRange.js";
import { signDownloadToken, verifyDownloadToken } from "../lib/downloadToken.js";

function createTestApp() {
  const app = express();
  app.use(express.json());
  app.use(resourceRouter);
  return app;
}

const sampleFileResource = {
  id: "res-file-1",
  title: "Large Dataset",
  price: "1.00",
  walletAddress: "GCREATOR123",
  listed: true,
  resourceType: "file",
  storagePath: "res-file-1/dataset.bin",
  onchainStatus: "none",
};

describe("httpRange helpers (#356)", () => {
  it("parses valid closed, open-ended, and suffix byte ranges", () => {
    expect(parseByteRange("bytes=0-99", 1000)).toEqual({
      kind: "valid",
      start: 0,
      end: 99,
      totalSize: 1000,
    });
    expect(parseByteRange("bytes=500-", 1000)).toEqual({
      kind: "valid",
      start: 500,
      end: 999,
      totalSize: 1000,
    });
    expect(parseByteRange("bytes=-250", 1000)).toEqual({
      kind: "valid",
      start: 750,
      end: 999,
      totalSize: 1000,
    });
    expect(formatContentRange(0, 99, 1000)).toBe("bytes 0-99/1000");
    expect(formatUnsatisfiableContentRange(1000)).toBe("bytes */1000");
  });

  it("classifies out-of-bounds ranges as unsatisfiable and invalid syntax as malformed", () => {
    expect(parseByteRange("bytes=1000-1200", 1000)).toEqual({
      kind: "unsatisfiable",
      totalSize: 1000,
    });
    expect(parseByteRange("bytes=500-400", 1000)).toEqual({
      kind: "unsatisfiable",
      totalSize: 1000,
    });
    expect(parseByteRange("items=0-10", 1000)).toEqual({ kind: "malformed" });
    expect(parseByteRange("bytes=0-10, 20-30", 1000)).toEqual({ kind: "malformed" });
  });
});

describe("downloadToken helpers (#356)", () => {
  it("signs and verifies a short-lived token bound to paymentId, resourceId, and payerAddress", () => {
    const nowMs = 1_700_000_000_000;
    const { token, expiresAt } = signDownloadToken(
      { paymentId: "pay-1", resourceId: "res-1", payerAddress: "GBUYER" },
      { ttlSeconds: 120, nowMs, secret: "test-secret-123456" },
    );

    expect(expiresAt).toBe(1_700_000_120);

    const valid = verifyDownloadToken(token, {
      expectedResourceId: "res-1",
      nowMs: nowMs + 60_000,
      secret: "test-secret-123456",
    });
    expect(valid).toEqual({
      valid: true,
      payload: {
        paymentId: "pay-1",
        resourceId: "res-1",
        payerAddress: "GBUYER",
        iat: 1_700_000_000,
        exp: 1_700_000_120,
      },
    });
  });

  it("rejects expired, tampered, and cross-resource tokens", () => {
    const nowMs = 1_700_000_000_000;
    const { token } = signDownloadToken(
      { paymentId: "pay-1", resourceId: "res-1", payerAddress: "GBUYER" },
      { ttlSeconds: 60, nowMs, secret: "test-secret-123456" },
    );

    expect(
      verifyDownloadToken(token, {
        expectedResourceId: "res-1",
        nowMs: nowMs + 61_000,
        secret: "test-secret-123456",
      }),
    ).toEqual({ valid: false, reason: "expired" });

    expect(
      verifyDownloadToken(token, {
        expectedResourceId: "res-other",
        nowMs,
        secret: "test-secret-123456",
      }),
    ).toEqual({ valid: false, reason: "resource_mismatch" });

    expect(
      verifyDownloadToken(`${token}x`, {
        expectedResourceId: "res-1",
        nowMs,
        secret: "test-secret-123456",
      }),
    ).toEqual({ valid: false, reason: "invalid_signature" });
  });
});

describe("GET /resources/:id streaming range downloads & resumable tokens (#356)", () => {
  beforeEach(() => {
    mockStreamFile.mockReset();
    mockGetResourceById.mockReset();
    mockDbInsert.mockReset();
    mockDbSelect.mockReset();
    mockPaywallCalled.mockReset();
    mockGetOnChainPrice.mockReset();

    mockGetOnChainPrice.mockResolvedValue({ price: "1.0000000", creator: "GCREATOR123" });
    mockGetResourceById.mockResolvedValue(sampleFileResource);

    mockDbSelect.mockImplementation(() => ({
      from: () => ({
        where: () => Promise.resolve([sampleFileResource]),
      }),
    }));

    mockDbInsert.mockImplementation(() => ({
      values: () => ({
        returning: () =>
          Promise.resolve([
            {
              id: "pay-uuid-1",
              amount: "1.00",
              recipientAddress: "GCREATOR123",
              paidAt: new Date("2026-01-01T00:00:00Z"),
            },
          ]),
      }),
    }));
  });

  it("streams full file with ETag, Content-Length, Accept-Ranges, and issues signed download token", async () => {
    const payload = Buffer.from("0123456789abcdef");
    mockStreamFile.mockResolvedValue({
      status: 200,
      stream: Readable.from([payload.subarray(0, 8), payload.subarray(8)]),
      mimeType: "application/octet-stream",
      contentLength: payload.length,
      etag: '"etag-abc"',
      acceptRanges: "bytes",
    });

    const xPayment = Buffer.from(JSON.stringify({ payload: { source: "GBUYER123" } })).toString(
      "base64",
    );

    const res = await request(createTestApp())
      .get("/resources/res-file-1")
      .set("X-Payment", xPayment)
      .buffer(true)
      .parse((response, callback) => {
        const chunks: Buffer[] = [];
        response.on("data", (c: Buffer) => chunks.push(c));
        response.on("end", () => callback(null, Buffer.concat(chunks)));
      });

    expect(res.status).toBe(200);
    expect(mockPaywallCalled).toHaveBeenCalledTimes(1);
    expect(Buffer.isBuffer(res.body) ? res.body.toString() : res.text).toBe("0123456789abcdef");
    expect(res.headers["etag"]).toBe('"etag-abc"');
    expect(res.headers["accept-ranges"]).toBe("bytes");
    expect(res.headers["content-length"]).toBe("16");
    expect(res.headers["x-payment-id"]).toBe("pay-uuid-1");
    expect(res.headers["x-download-token"]).toBeTruthy();
    expect(res.headers["x-download-token-expires-at"]).toBeTruthy();
  });

  it("serves 206 Partial Content for Range requests and allows resuming via X-Download-Token without triggering 402", async () => {
    const { token } = signDownloadToken(
      { paymentId: "pay-uuid-1", resourceId: "res-file-1", payerAddress: "GBUYER123" },
      { secret: "unit-test-download-token-secret-1234" },
    );

    mockStreamFile.mockResolvedValue({
      status: 206,
      stream: Readable.from([Buffer.from("89ab")]),
      mimeType: "application/octet-stream",
      contentLength: 4,
      contentRange: "bytes 8-11/16",
      etag: '"etag-abc"',
      acceptRanges: "bytes",
    });

    const res = await request(createTestApp())
      .get("/resources/res-file-1")
      .set("X-Download-Token", token)
      .set("Range", "bytes=8-11")
      .buffer(true)
      .parse((response, callback) => {
        const chunks: Buffer[] = [];
        response.on("data", (c: Buffer) => chunks.push(c));
        response.on("end", () => callback(null, Buffer.concat(chunks)));
      });

    expect(res.status).toBe(206);
    expect(mockPaywallCalled).not.toHaveBeenCalled();
    expect(mockDbInsert).not.toHaveBeenCalled();
    expect(mockStreamFile).toHaveBeenCalledWith(
      "res-file-1/dataset.bin",
      expect.objectContaining({
        rangeHeader: "bytes=8-11",
      }),
    );
    expect(res.headers["content-range"]).toBe("bytes 8-11/16");
    expect(res.headers["content-length"]).toBe("4");
    expect(res.headers["x-download-token-resumed"]).toBe("true");
    expect(Buffer.isBuffer(res.body) ? res.body.toString() : res.text).toBe("89ab");
  });

  it("rejects expired download tokens with 401 before streaming", async () => {
    const { token } = signDownloadToken(
      { paymentId: "pay-uuid-1", resourceId: "res-file-1", payerAddress: "GBUYER123" },
      {
        ttlSeconds: 10,
        nowMs: Date.now() - 60_000,
        secret: "unit-test-download-token-secret-1234",
      },
    );

    const res = await request(createTestApp())
      .get("/resources/res-file-1")
      .set("X-Download-Token", token);

    expect(res.status).toBe(401);
    expect(res.body.error).toBe("download_token_expired");
    expect(mockStreamFile).not.toHaveBeenCalled();
    expect(mockPaywallCalled).not.toHaveBeenCalled();
  });

  it("passes AbortSignal to streamFile and aborts upstream when request closes early", async () => {
    let capturedSignal: AbortSignal | undefined;
    mockStreamFile.mockImplementation(async (_path: string, opts: { signal?: AbortSignal }) => {
      capturedSignal = opts.signal;
      return {
        status: 200,
        stream: new Readable({
          read() {
            // Keep open briefly; pipeline completes once ended.
          },
        }),
        mimeType: "application/octet-stream",
        contentLength: 100,
        acceptRanges: "bytes",
      };
    });

    const app = createTestApp();
    const server = app.listen(0);
    const addr = server.address() as { port: number };

    try {
      const { token } = signDownloadToken(
        { paymentId: "pay-uuid-1", resourceId: "res-file-1", payerAddress: "GBUYER123" },
        { secret: "unit-test-download-token-secret-1234" },
      );

      const controller = new AbortController();
      setTimeout(() => controller.abort(), 30);

      await fetch(`http://127.0.0.1:${addr.port}/resources/res-file-1`, {
        headers: { "X-Download-Token": token },
        signal: controller.signal,
      }).catch(() => undefined);

      await new Promise((r) => setTimeout(r, 30));
      expect(capturedSignal).toBeDefined();
      expect(capturedSignal?.aborted).toBe(true);
    } finally {
      server.close();
    }
  });
});
