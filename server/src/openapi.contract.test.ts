import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";

const {
  mockProbeDatabase,
  mockProbeSorobanRpc,
  mockRegistryCount,
  mockListCatalog,
  mockCountCatalog,
  mockGetResourceMeta,
} = vi.hoisted(() => ({
  mockProbeDatabase: vi.fn(),
  mockProbeSorobanRpc: vi.fn(),
  mockRegistryCount: vi.fn(),
  mockListCatalog: vi.fn(),
  mockCountCatalog: vi.fn(),
  mockGetResourceMeta: vi.fn(),
}));

vi.mock("./config.js", () => ({
  config: {
    NODE_ENV: "test",
    PORT: 4021,
    BASE_URL: "http://localhost:4021",
    WEB_APP_URL: "http://localhost:5173",
    ALLOWED_ORIGINS: undefined,
    STELLAR_NETWORK: "testnet",
    NETWORK: "stellar:testnet",
    FACILITATOR_URL: "https://facilitator.test",
    PAY_TO: "GTESTPAYTO",
    AGENT_SECRET_KEY: "STESTAGENT",
    USDC_CONTRACT_ID: "CUSDC",
    SOROBAN_RPC_URL: "https://rpc.test",
    VAULT_REGISTRY_CONTRACT_ID: "CREGISTRY",
    REGISTRY_CONTRACT_ID: "CREGISTRY",
    REGISTRY_SECRET_KEY: "SREGISTRY",
    OPENROUTER_API_KEY: "sk-test",
    OPENROUTER_MODEL: "anthropic/claude-sonnet-4",
    DATABASE_URL: "postgresql://localhost:5432/test",
    SUPABASE_URL: "https://supabase.test",
    SUPABASE_SERVICE_KEY: "service-key",
    SUPABASE_STORAGE_BUCKET: "resources",
    MAX_FILE_SIZE_MB: 50,
    MAX_JSON_BODY_SIZE: "1mb",
    ALLOWED_UPLOAD_MIME_TYPES: "application/pdf,image/png,text/plain",
    METRICS_TOKEN: undefined,
    METRICS_ALLOWED_CIDRS: undefined,
    SENTRY_DSN: undefined,
    VERIFICATION_PRICE: "0.10",
    VERIFICATION_PROMPT_COST_PER_1M: 3,
    VERIFICATION_COMPLETION_COST_PER_1M: 15,
    RATE_LIMIT_VERIFY_IP_MAX: 100,
    RATE_LIMIT_VERIFY_IP_WINDOW_MS: 60_000,
    RATE_LIMIT_VERIFY_WALLET_MAX: 100,
    RATE_LIMIT_VERIFY_WALLET_WINDOW_MS: 60_000,
    RATE_LIMIT_PUBLISH_IP_MAX: 100,
    RATE_LIMIT_PUBLISH_IP_WINDOW_MS: 60_000,
    RATE_LIMIT_PUBLISH_WALLET_MAX: 100,
    RATE_LIMIT_PUBLISH_WALLET_WINDOW_MS: 60_000,
    REDIS_URL: undefined,
    REQUIRE_REQUEST_SIGNATURE: false,
    SIGNATURE_MAX_SKEW_MS: 300_000,
    REQUEST_TIMEOUT_MS: 30_000,
    GRACEFUL_SHUTDOWN_TIMEOUT_MS: 10_000,
    SHUTDOWN_TIMEOUT_MS: undefined,
    IDEMPOTENCY_TTL_MS: 86_400_000,
    CATALOG_CACHE_TTL_MS: 10_000,
    CATALOG_CACHE_MAX_KEYS: 200,
    WEBHOOK_MAX_CONCURRENCY: 5,
    WEBHOOK_TIMEOUT_MS: 5_000,
    WEBHOOK_MAX_ATTEMPTS: 3,
    WEBHOOK_BASE_BACKOFF_MS: 10,
  },
}));

vi.mock("./lib/sentry.js", () => ({
  initSentry: vi.fn(),
  captureServerException: vi.fn(),
}));

vi.mock("./db/client.js", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => Promise.resolve([]),
        orderBy: () => Promise.resolve([]),
      }),
    }),
    insert: () => ({ values: () => ({ returning: () => Promise.resolve([]) }) }),
    update: () => ({ set: () => ({ where: () => Promise.resolve() }) }),
    delete: () => ({ where: () => ({ returning: () => Promise.resolve([]) }) }),
    execute: () => Promise.resolve([]),
  },
  pgClient: { end: vi.fn() },
  startPoolMetrics: vi.fn(),
  stopPoolMetrics: vi.fn(),
}));

vi.mock("./lib/probes.js", () => ({
  probeDatabase: mockProbeDatabase,
  probeSorobanRpc: mockProbeSorobanRpc,
}));

vi.mock("./lib/x402.js", () => ({
  network: "stellar:testnet",
  facilitatorClient: {},
  sharedX402ResourceServer: {},
}));

vi.mock("@x402/express", () => ({
  paymentMiddleware: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

vi.mock("./services/registryClient.js", () => ({
  NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
  registryClient: { count: mockRegistryCount },
  registryKeypair: { publicKey: () => "GTEST" },
  setPrice: vi.fn(),
  transferOwnership: vi.fn(),
  buildRegisterTx: vi.fn(),
  submitSignedTx: vi.fn(),
  getResource: vi.fn(),
  resourceExists: vi.fn(),
}));

vi.mock("./services/resourceService.js", () => ({
  createFileResource: vi.fn(),
  createLinkResource: vi.fn(),
  listCatalog: mockListCatalog,
  countCatalog: mockCountCatalog,
  getResourceMeta: mockGetResourceMeta,
  getVerificationDetails: vi.fn(),
  delistResource: vi.fn(),
  getResourceById: vi.fn(),
  saveResourceTags: vi.fn(),
}));

vi.mock("./services/publisherService.js", () => ({
  registerPublisher: vi.fn(),
  getPublisherResources: vi.fn(),
  getPublisherById: vi.fn(),
}));

vi.mock("./services/verificationService.js", () => ({
  checkOriginality: vi.fn(),
}));

vi.mock("./storage/supabaseStorage.js", () => ({
  downloadFile: vi.fn(),
  uploadFile: vi.fn(),
}));

vi.mock("./lib/stellarRegistry.js", () => ({
  getOnChainPrice: vi.fn(),
  normalizeUsdcPrice: (p: string) => p,
}));

vi.mock("./middleware/rateLimiters.js", () => ({
  publishIpRateLimit: (_req: unknown, _res: unknown, next: () => void) => next(),
  publishWalletRateLimit: (_req: unknown, _res: unknown, next: () => void) => next(),
  verifyIpRateLimit: (_req: unknown, _res: unknown, next: () => void) => next(),
  verifyWalletRateLimit: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import { createApp } from "./app.js";
import { openApiSpec } from "./openapi.js";
import { openApiSpecEtag } from "./routes/docs.js";
import { __resetLifecycle, beginShutdown } from "./lib/lifecycle.js";
import {
  diffRoutesWithOpenApi,
  getResponseJsonSchema,
  validateAgainstSchema,
  validateOpenApiDocument,
} from "./lib/openapiContract.js";

describe("OpenAPI 3.1 contract verification (#362)", () => {
  const app = createApp();

  beforeEach(() => {
    __resetLifecycle();
    mockProbeDatabase.mockReset();
    mockProbeSorobanRpc.mockReset();
    mockRegistryCount.mockReset();
    mockListCatalog.mockReset();
    mockCountCatalog.mockReset();
    mockGetResourceMeta.mockReset();
  });

  it("matches every registered Express route in createApp() with server/src/openapi.ts (bidirectional)", () => {
    const diff = diffRoutesWithOpenApi(app, openApiSpec);

    expect(diff.missingFromOpenApi).toEqual([]);
    expect(diff.missingFromExpress).toEqual([]);
  });

  it("passes strict OpenAPI 3.1.0 validation with zero dangling $ref pointers", () => {
    const validation = validateOpenApiDocument(openApiSpec);
    expect(validation.errors).toEqual([]);
    expect(validation.valid).toBe(true);
  });

  it("defines accurate ApiKeyAuth, X402Payment, and RequestSignature security schemes", () => {
    const schemes = openApiSpec.components.securitySchemes;

    expect(schemes.ApiKeyAuth).toMatchObject({
      type: "apiKey",
      in: "header",
      name: "x-api-key",
    });
    expect(schemes.X402Payment).toMatchObject({
      type: "apiKey",
      in: "header",
      name: "X-Payment",
    });
    expect(schemes.RequestSignature).toMatchObject({
      type: "apiKey",
      in: "header",
      name: "X-Signature",
    });
  });

  it("serves GET /openapi.json with ETag caching and returns 304 on matching If-None-Match", async () => {
    const first = await request(app).get("/openapi.json");
    expect(first.status).toBe(200);
    expect(first.headers.etag).toBe(openApiSpecEtag);
    expect(first.headers["cache-control"]).toBe("public, max-age=300");
    expect(first.body.openapi).toBe("3.1.0");

    const cached = await request(app).get("/openapi.json").set("If-None-Match", openApiSpecEtag);
    expect(cached.status).toBe(304);
    expect(cached.text).toBe("");
  });

  it("validates live health and readiness responses against their documented schemas", async () => {
    const healthRes = await request(app).get("/health");
    expect(healthRes.status).toBe(200);
    const healthSchema = getResponseJsonSchema(openApiSpec, "/health", "get", 200)!;
    expect(validateAgainstSchema(healthRes.body, healthSchema, openApiSpec)).toEqual({
      valid: true,
      errors: [],
    });

    mockProbeDatabase.mockResolvedValue({ status: "ok", latencyMs: 2 });
    mockProbeSorobanRpc.mockResolvedValue({ status: "ok", latencyMs: 5 });

    const readyOk = await request(app).get("/health/ready");
    expect(readyOk.status).toBe(200);
    const ready200Schema = getResponseJsonSchema(openApiSpec, "/health/ready", "get", 200)!;
    expect(validateAgainstSchema(readyOk.body, ready200Schema, openApiSpec)).toEqual({
      valid: true,
      errors: [],
    });

    // Shutting down readiness probe returns 503 matching documented ReadinessResponse schema
    beginShutdown();
    const ready503 = await request(app).get("/ready");
    expect(ready503.status).toBe(503);
    const ready503Schema = getResponseJsonSchema(openApiSpec, "/ready", "get", 503)!;
    expect(validateAgainstSchema(ready503.body, ready503Schema, openApiSpec)).toEqual({
      valid: true,
      errors: [],
    });
  });

  it("validates live registry status (200 and 503) responses against their documented schemas", async () => {
    mockRegistryCount.mockResolvedValue({ result: 17 });
    const okRes = await request(app).get("/registry/status");
    expect(okRes.status).toBe(200);
    const okSchema = getResponseJsonSchema(openApiSpec, "/registry/status", "get", 200)!;
    expect(validateAgainstSchema(okRes.body, okSchema, openApiSpec)).toEqual({
      valid: true,
      errors: [],
    });

    mockRegistryCount.mockRejectedValue(new Error("RPC unreachable"));
    const errRes = await request(app).get("/registry/status");
    expect(errRes.status).toBe(503);
    const errSchema = getResponseJsonSchema(openApiSpec, "/registry/status", "get", 503)!;
    expect(validateAgainstSchema(errRes.body, errSchema, openApiSpec)).toEqual({
      valid: true,
      errors: [],
    });
  });

  it("validates live catalog (200 and 400) responses against their documented schemas", async () => {
    mockListCatalog.mockResolvedValue([
      {
        id: "res-1",
        title: "Stellar Guide",
        description: "Comprehensive handbook",
        price: "1.50",
        walletAddress: "GTESTWALLET",
        resourceType: "file",
        verificationStatus: "verified",
        listed: true,
        onchainStatus: "registered",
        onchainTxHash: null,
        tags: ["stellar", "x402"],
        contentHash: "a".repeat(64),
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ]);
    mockCountCatalog.mockResolvedValue(1);

    const okRes = await request(app).get("/resources");
    expect(okRes.status).toBe(200);
    const okSchema = getResponseJsonSchema(openApiSpec, "/resources", "get", 200)!;
    expect(validateAgainstSchema(okRes.body, okSchema, openApiSpec)).toEqual({
      valid: true,
      errors: [],
    });

    const badQueryRes = await request(app).get("/resources").query({ limit: "9999" });
    expect(badQueryRes.status).toBe(400);
    const errSchema = getResponseJsonSchema(openApiSpec, "/resources", "get", 400)!;
    expect(validateAgainstSchema(badQueryRes.body, errSchema, openApiSpec)).toEqual({
      valid: true,
      errors: [],
    });
  });

  it("validates live error path responses (404 and 401) against their documented Error schema", async () => {
    mockGetResourceMeta.mockResolvedValue(null);
    const notFoundRes = await request(app).get("/resources/missing-id/meta");
    expect(notFoundRes.status).toBe(404);
    const notFoundSchema = getResponseJsonSchema(openApiSpec, "/resources/{id}/meta", "get", 404)!;
    expect(validateAgainstSchema(notFoundRes.body, notFoundSchema, openApiSpec)).toEqual({
      valid: true,
      errors: [],
    });

    const unauthRes = await request(app).get("/publishers/me");
    expect(unauthRes.status).toBe(401);
    const unauthSchema = getResponseJsonSchema(openApiSpec, "/publishers/me", "get", 401)!;
    expect(validateAgainstSchema(unauthRes.body, unauthSchema, openApiSpec)).toEqual({
      valid: true,
      errors: [],
    });
  });
});
