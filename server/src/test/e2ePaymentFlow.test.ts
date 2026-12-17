import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express, { type Express } from "express";
import request from "supertest";
import { HTTPFacilitatorClient, x402ResourceServer } from "@x402/core/server";
import type {
  PaymentPayload,
  PaymentRequirements,
  SettleResponse,
  SupportedResponse,
  VerifyResponse,
} from "@x402/core/types";
import { ExactStellarScheme } from "@x402/stellar/exact/server";
import { Keypair } from "@stellar/stellar-sdk";
import {
  buildSignedPaymentHeader,
  startMockFacilitator,
  type MockFacilitatorServer,
} from "./mockFacilitator.js";

const TEST_WALLETS = vi.hoisted(() => ({
  platform: "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7",
  publisher: "GBBM6BKZPEHWYO3E3YKREDPQXMS4VK35YLNU7NFBRI26RAN7GI5POFBB",
  buyer: "GDQNY3PBOJOKYZSRMK2S7LHHGWZIUISD4QORETLMXEWXBI7KFZZMKTL3",
}));

// ── In-memory database & external dependency state ───────────────────────────

interface InMemoryStore {
  publishers: Array<Record<string, any>>;
  resources: Array<Record<string, any>>;
  verifications: Array<Record<string, any>>;
  payments: Array<Record<string, any>>;
  storage: Map<string, { buffer: Buffer; mimeType: string }>;
  onChainResources: Map<string, { id: string; creator: string; price: bigint }>;
  idSeq: number;
}

const store: InMemoryStore = {
  publishers: [],
  resources: [],
  verifications: [],
  payments: [],
  storage: new Map(),
  onChainResources: new Map(),
  idSeq: 0,
};

function nextId(prefix: string): string {
  store.idSeq++;
  return `${prefix}_${String(store.idSeq).padStart(4, "0")}`;
}

function resetStore(): void {
  store.publishers.length = 0;
  store.resources.length = 0;
  store.verifications.length = 0;
  store.payments.length = 0;
  store.storage.clear();
  store.onChainResources.clear();
  store.idSeq = 0;
}

// Column name (snake_case) -> Drizzle JS property (camelCase)
const COLUMN_TO_PROP: Record<string, string> = {
  id: "id",
  name: "name",
  email: "email",
  wallet_address: "walletAddress",
  api_key_hash: "apiKeyHash",
  created_at: "createdAt",
  publisher_id: "publisherId",
  title: "title",
  description: "description",
  price: "price",
  resource_type: "resourceType",
  storage_path: "storagePath",
  thumbnail_path: "thumbnailPath",
  content_hash: "contentHash",
  external_url: "externalUrl",
  mime_type: "mimeType",
  verification_status: "verificationStatus",
  verification_id: "verificationId",
  listed: "listed",
  onchain_status: "onchainStatus",
  onchain_tx_hash: "onchainTxHash",
  tags: "tags",
  resource_id: "resourceId",
  is_original: "isOriginal",
  confidence: "confidence",
  flags: "flags",
  prompt_tokens: "promptTokens",
  completion_tokens: "completionTokens",
  total_tokens: "totalTokens",
  estimated_cost: "estimatedCost",
  checked_at: "checkedAt",
  payer_address: "payerAddress",
  recipient_address: "recipientAddress",
  amount: "amount",
  paid_at: "paidAt",
};

type FilterExpr =
  | { __op: "eq"; col: any; val: unknown }
  | { __op: "and"; conds: FilterExpr[] }
  | { __op: "inArray"; col: any; vals: unknown[] };

type OrderExpr = { __op: "desc"; col: any };

function resolveColProp(col: any): string {
  const rawName = typeof col === "string" ? col : col?.name;
  return COLUMN_TO_PROP[rawName] ?? rawName;
}

function matchesFilter(row: Record<string, any>, filter?: FilterExpr): boolean {
  if (!filter) return true;
  if (filter.__op === "eq") {
    return row[resolveColProp(filter.col)] === filter.val;
  }
  if (filter.__op === "inArray") {
    return filter.vals.includes(row[resolveColProp(filter.col)]);
  }
  if (filter.__op === "and") {
    return filter.conds.every((c) => matchesFilter(row, c));
  }
  return true;
}

function tableNameOf(table: any): "publishers" | "resources" | "verifications" | "payments" {
  const sym = Object.getOwnPropertySymbols(table).find((s) => s.toString().includes("Name"));
  const name = sym ? table[sym] : table?.__tableName;
  if (
    name === "publishers" ||
    name === "resources" ||
    name === "verifications" ||
    name === "payments"
  ) {
    return name;
  }
  throw new Error(`Unknown table in E2E in-memory DB: ${String(name)}`);
}

function projectRow(row: Record<string, any>, cols?: Record<string, any>): Record<string, any> {
  if (!cols) return { ...row };
  const projected: Record<string, any> = {};
  for (const [alias, col] of Object.entries(cols)) {
    projected[alias] = row[resolveColProp(col)];
  }
  return projected;
}

// ── Hoisted facilitator delegate (bound to live mockFacilitator in beforeAll) ─

const facilitatorRef = vi.hoisted(() => ({
  client: null as HTTPFacilitatorClient | null,
}));

const delegatingFacilitatorClient = {
  get url() {
    return facilitatorRef.client?.url ?? "http://127.0.0.1:0";
  },
  getSupported(): Promise<SupportedResponse> {
    if (!facilitatorRef.client) {
      throw new Error("Mock facilitator client not initialized");
    }
    return facilitatorRef.client.getSupported();
  },
  verify(
    paymentPayload: PaymentPayload,
    paymentRequirements: PaymentRequirements,
  ): Promise<VerifyResponse> {
    if (!facilitatorRef.client) {
      throw new Error("Mock facilitator client not initialized");
    }
    return facilitatorRef.client.verify(paymentPayload, paymentRequirements);
  },
  settle(
    paymentPayload: PaymentPayload,
    paymentRequirements: PaymentRequirements,
  ): Promise<SettleResponse> {
    if (!facilitatorRef.client) {
      throw new Error("Mock facilitator client not initialized");
    }
    return facilitatorRef.client.settle(paymentPayload, paymentRequirements);
  },
} as unknown as HTTPFacilitatorClient;

// ── Module mocks (purely offline, zero external network or DB credentials) ───

vi.mock("drizzle-orm", async (importOriginal) => {
  const actual = await importOriginal<typeof import("drizzle-orm")>();
  return {
    ...actual,
    eq: (col: any, val: unknown) => ({ __op: "eq", col, val }),
    and: (...conds: FilterExpr[]) => ({ __op: "and", conds }),
    inArray: (col: any, vals: unknown[]) => ({ __op: "inArray", col, vals }),
    desc: (col: any) => ({ __op: "desc", col }),
  };
});

vi.mock("../config.js", () => ({
  config: {
    NODE_ENV: "test",
    PORT: 4021,
    BASE_URL: "http://localhost:4021",
    WEB_APP_URL: "http://localhost:5173",
    STELLAR_NETWORK: "testnet",
    NETWORK: "stellar:testnet",
    FACILITATOR_URL: "http://127.0.0.1:0",
    PAY_TO: TEST_WALLETS.platform,
    VERIFICATION_PRICE: "0.10",
    OPENROUTER_MODEL: "mock-verifier-v1",
    MAX_FILE_SIZE_MB: 50,
    MAX_JSON_BODY_SIZE: "1mb",
    ALLOWED_UPLOAD_MIME_TYPES:
      "application/pdf,image/png,image/jpeg,text/plain,text/markdown,application/json",
    IDEMPOTENCY_TTL_MS: 86_400_000,
    CATALOG_CACHE_TTL_MS: 10_000,
    CATALOG_CACHE_MAX_KEYS: 200,
    REQUIRE_REQUEST_SIGNATURE: false,
    SIGNATURE_MAX_SKEW_MS: 300_000,
    RATE_LIMIT_VERIFY_IP_MAX: 1000,
    RATE_LIMIT_VERIFY_IP_WINDOW_MS: 60_000,
    RATE_LIMIT_VERIFY_WALLET_MAX: 1000,
    RATE_LIMIT_VERIFY_WALLET_WINDOW_MS: 3_600_000,
    RATE_LIMIT_PUBLISH_IP_MAX: 1000,
    RATE_LIMIT_PUBLISH_IP_WINDOW_MS: 60_000,
    RATE_LIMIT_PUBLISH_WALLET_MAX: 1000,
    RATE_LIMIT_PUBLISH_WALLET_WINDOW_MS: 3_600_000,
    REDIS_URL: undefined,
  },
}));

vi.mock("../lib/logger.js", () => ({
  rootLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

vi.mock("../lib/x402.js", () => {
  const net = "stellar:testnet";
  const resourceServer = new x402ResourceServer(delegatingFacilitatorClient).register(
    net,
    new ExactStellarScheme(),
  );
  return {
    network: net,
    facilitatorClient: delegatingFacilitatorClient,
    sharedX402ResourceServer: resourceServer,
  };
});

vi.mock("../db/client.js", () => ({
  db: {
    insert: (table: any) => ({
      values: (vals: Record<string, any>) => ({
        returning: async () => {
          const name = tableNameOf(table);
          const now = new Date();
          let record: Record<string, any>;
          if (name === "publishers") {
            if (store.publishers.some((p) => p.email === vals.email)) {
              throw new Error("duplicate key value violates unique constraint");
            }
            record = { id: nextId("pub"), createdAt: now, ...vals };
          } else if (name === "resources") {
            record = {
              id: nextId("res"),
              description: null,
              storagePath: null,
              thumbnailPath: null,
              contentHash: null,
              externalUrl: null,
              mimeType: null,
              verificationStatus: "pending",
              verificationId: null,
              listed: false,
              onchainStatus: "none",
              onchainTxHash: null,
              tags: [],
              createdAt: now,
              ...vals,
            };
          } else if (name === "verifications") {
            record = { id: nextId("ver"), checkedAt: now, ...vals };
          } else {
            record = { id: nextId("pay"), paidAt: now, ...vals };
          }
          store[name].push(record);
          return [record];
        },
      }),
    }),
    update: (table: any) => ({
      set: (patch: Record<string, any>) => ({
        where: (filter: FilterExpr) => {
          const name = tableNameOf(table);
          const updated: Array<Record<string, any>> = [];
          for (const row of store[name]) {
            if (matchesFilter(row, filter)) {
              Object.assign(row, patch);
              updated.push(row);
            }
          }
          const promise = Promise.resolve(updated) as Promise<any> & {
            returning: () => Promise<Array<Record<string, any>>>;
          };
          promise.returning = async () => updated;
          return promise;
        },
      }),
    }),
    select: (cols?: Record<string, any>) => ({
      from: (table: any) => {
        const name = tableNameOf(table);
        const execute = (filter?: FilterExpr, order?: OrderExpr) => {
          let rows = store[name].filter((r) => matchesFilter(r, filter));
          if (order?.__op === "desc") {
            const prop = resolveColProp(order.col);
            rows = [...rows].sort((a, b) => {
              const av = a[prop] instanceof Date ? a[prop].getTime() : a[prop];
              const bv = b[prop] instanceof Date ? b[prop].getTime() : b[prop];
              return bv > av ? 1 : bv < av ? -1 : 0;
            });
          }
          return rows.map((r) => projectRow(r, cols));
        };

        return {
          where: (filter: FilterExpr) => {
            const resultPromise = Promise.resolve(execute(filter)) as Promise<any[]> & {
              orderBy: (order: OrderExpr) => Promise<any[]>;
            };
            resultPromise.orderBy = async (order: OrderExpr) => execute(filter, order);
            return resultPromise;
          },
          orderBy: async (order: OrderExpr) => execute(undefined, order),
          then: (onFulfilled: (rows: any[]) => any, onRejected?: (err: unknown) => any) =>
            Promise.resolve(execute()).then(onFulfilled, onRejected),
        };
      },
    }),
  },
}));

vi.mock("../storage/supabaseStorage.js", () => ({
  uploadFile: vi.fn(async (resourceId: string, buffer: Buffer, filename: string, mimeType: string) => {
    const path = `${resourceId}/${filename}`;
    store.storage.set(path, { buffer: Buffer.from(buffer), mimeType });
    return path;
  }),
  downloadFile: vi.fn(async (storagePath: string) => {
    const entry = store.storage.get(storagePath);
    if (!entry) throw new Error(`File not found in mock storage: ${storagePath}`);
    return entry;
  }),
  deleteFile: vi.fn(async (storagePath: string) => {
    store.storage.delete(storagePath);
  }),
}));

vi.mock("../services/verificationService.js", () => ({
  checkOriginality: vi.fn(async () => ({
    isOriginal: true,
    confidence: 0.96,
    flags: [],
    usage: {
      promptTokens: 120,
      completionTokens: 45,
      totalTokens: 165,
      estimatedCostUsd: 0.001035,
    },
  })),
}));

vi.mock("../services/registryClient.js", () => ({
  NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
  registryClient: {},
  registryKeypair: { publicKey: () => "GREGISTRY_KEY" },
  getResource: vi.fn(async (id: string) => store.onChainResources.get(id) ?? null),
  setPrice: vi.fn(),
  transferOwnership: vi.fn(),
  buildRegisterTx: vi.fn(),
  submitSignedTx: vi.fn(),
  delistOnChain: vi.fn(async () => ({ txHash: "delist-tx", success: true })),
}));

vi.mock("../lib/stellarRegistry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/stellarRegistry.js")>();
  return {
    ...actual,
    // Bypass the 5-minute TTL cache in E2E tests so price-mismatch mutations take effect immediately.
    getOnChainPrice: vi.fn(async (resourceId: string) => {
      const rec = store.onChainResources.get(resourceId);
      if (!rec) {
        throw new actual.OnChainLookupError(`Resource ${resourceId} not found on-chain`);
      }
      return {
        price: actual.stroopsToUsdc(rec.price),
        creator: rec.creator,
        cached: false,
      };
    }),
  };
});

// ── E2E Test Suite ───────────────────────────────────────────────────────────

describe("E2E x402 payment lifecycle integration (#367)", () => {
  let facilitator: MockFacilitatorServer;
  let app: Express;
  let resetPaywallCache: () => void;

  const PUBLISHER_WALLET = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2)).publicKey();
  const BUYER_WALLET = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 3)).publicKey();

  beforeAll(async () => {
    facilitator = await startMockFacilitator({
      networks: ["stellar:testnet"],
      timeoutDelayMs: 500,
    });
    facilitatorRef.client = new HTTPFacilitatorClient({
      url: facilitator.url,
      timeoutMs: 300,
    });

    // Dynamically import Express routers AFTER mockFacilitator is listening so
    // @x402/express's eager `/supported` handshake connects cleanly on startup.
    const [
      { default: publisherRouter },
      { default: verifyRouter },
      { default: resourceRouter },
      { default: paymentsRouter },
      { __resetDynamicPaywallCache },
    ] = await Promise.all([
      import("../routes/publishers.js"),
      import("../routes/verify.js"),
      import("../routes/resources.js"),
      import("../routes/payments.js"),
      import("../middleware/dynamicPaywall.js"),
    ]);

    resetPaywallCache = __resetDynamicPaywallCache;

    app = express();
    app.use(express.json());
    app.use(publisherRouter);
    app.use(verifyRouter);
    app.use(resourceRouter);
    app.use(paymentsRouter);
  });

  afterAll(async () => {
    await facilitator.close();
  });

  beforeEach(() => {
    resetStore();
    facilitator.reset();
    resetPaywallCache();
  });

  async function publishAndVerifyResource(opts: {
    price?: string;
    onChainStroops?: bigint;
    type?: "file" | "link";
    fileContent?: string;
  } = {}) {
    const price = opts.price ?? "1.50";
    const onChainStroops = opts.onChainStroops ?? BigInt(Math.round(parseFloat(price) * 10_000_000));

    // 1. Register publisher
    const pubRes = await request(app).post("/publishers").send({
      name: "Alice Creator",
      email: `alice+${store.idSeq}@example.com`,
      walletAddress: PUBLISHER_WALLET,
    });
    expect(pubRes.status).toBe(201);
    const apiKey = pubRes.body.apiKey as string;

    // 2. Publish resource (file or link)
    let publishRes;
    if (opts.type === "link") {
      publishRes = await request(app)
        .post("/resources")
        .set("x-api-key", apiKey)
        .send({
          title: "Curated Research Link",
          description: "High-signal Stellar report",
          price,
          externalUrl: "https://example.com/premium-report",
        });
    } else {
      const content = opts.fileContent ?? "MindVault paid dataset contents v1\n";
      publishRes = await request(app)
        .post("/resources")
        .set("x-api-key", apiKey)
        .field("title", "Premium Dataset")
        .field("description", "Structured benchmark dataset")
        .field("price", price)
        .attach("file", Buffer.from(content, "utf8"), {
          filename: "dataset.txt",
          contentType: "text/plain",
        });
    }
    expect(publishRes.status).toBe(201);
    const resourceId = publishRes.body.id as string;

    // 3. Verify resource via x402-paywalled POST /verify-content
    const verifyChallenge = await request(app).post("/verify-content").send({
      content: "Original Stellar research content",
      resourceId,
    });
    expect(verifyChallenge.status).toBe(402);
    const verifyPaymentRequired = verifyChallenge.headers["payment-required"] as string;
    expect(verifyPaymentRequired).toBeTruthy();

    const verifyPaymentHeader = buildSignedPaymentHeader(verifyPaymentRequired, {
      payer: PUBLISHER_WALLET,
      nonce: `verify-nonce-${resourceId}`,
    });

    const verifyPaid = await request(app)
      .post("/verify-content")
      .set("payment-signature", verifyPaymentHeader)
      .send({
        content: "Original Stellar research content",
        resourceId,
      });
    expect(verifyPaid.status).toBe(200);
    expect(verifyPaid.body.isOriginal).toBe(true);

    // 4. Anchor price in mocked on-chain registry
    store.onChainResources.set(resourceId, {
      id: resourceId,
      creator: PUBLISHER_WALLET,
      price: onChainStroops,
    });

    return { apiKey, resourceId, price };
  }

  it("completes the full publish -> verify -> 402 -> settle -> file download -> receipt flow", async () => {
    const filePayload = "secret-dataset-row-1,42\nsecret-dataset-row-2,99\n";
    const { resourceId } = await publishAndVerifyResource({
      price: "1.50",
      type: "file",
      fileContent: filePayload,
    });

    // Step A: Unpaid GET /resources/:id returns 402 with x402 PaymentRequired challenge
    const challengeRes = await request(app).get(`/resources/${resourceId}`);
    expect(challengeRes.status).toBe(402);
    const paymentRequiredHeader = challengeRes.headers["payment-required"] as string;
    expect(paymentRequiredHeader).toBeTruthy();

    const decodedRequired = JSON.parse(
      Buffer.from(paymentRequiredHeader, "base64").toString("utf8"),
    );
    expect(decodedRequired.accepts[0]).toMatchObject({
      scheme: "exact",
      network: "stellar:testnet",
      payTo: PUBLISHER_WALLET,
      amount: "15000000", // 1.50 USDC in 7-decimal stroops
    });

    // Step B: Retry with signed payment header -> verifies, settles, delivers file
    const signedHeader = buildSignedPaymentHeader(paymentRequiredHeader, {
      payer: BUYER_WALLET,
      nonce: "happy-path-file-nonce-1",
    });

    const downloadRes = await request(app)
      .get(`/resources/${resourceId}`)
      .set("payment-signature", signedHeader);

    expect(downloadRes.status).toBe(200);
    expect(downloadRes.text).toBe(filePayload);
    expect(downloadRes.headers["payment-response"]).toBeTruthy();

    const settlement = JSON.parse(
      Buffer.from(downloadRes.headers["payment-response"] as string, "base64").toString("utf8"),
    );
    expect(settlement.success).toBe(true);
    expect(settlement.transaction).toMatch(/^mock_stellar_tx_/);

    const paymentId = downloadRes.headers["x-payment-id"] as string;
    expect(paymentId).toBeTruthy();
    expect(downloadRes.headers["x-payment-amount"]).toBe("1.50 USDC");
    expect(downloadRes.headers["x-payment-recipient"]).toBe(PUBLISHER_WALLET);

    // Step C: Verify persisted payment receipt & buyer payment history
    const receiptRes = await request(app).get(`/payments/${paymentId}/receipt`);
    expect(receiptRes.status).toBe(200);
    expect(receiptRes.body).toMatchObject({
      id: paymentId,
      resourceId,
      amount: "1.50",
      payerAddress: BUYER_WALLET,
      recipientAddress: PUBLISHER_WALLET,
    });

    const historyRes = await request(app).get(`/buyers/${BUYER_WALLET}/payments`);
    expect(historyRes.status).toBe(200);
    expect(historyRes.body).toHaveLength(1);
    expect(historyRes.body[0].id).toBe(paymentId);
  });

  it("refuses payment with HTTP 409 when DB price mismatches on-chain registry price", async () => {
    const { resourceId } = await publishAndVerifyResource({
      price: "1.50",
      onChainStroops: 25_000_000n, // 2.50 USDC on-chain vs 1.50 USDC in DB
      type: "link",
    });

    const beforeVerifyCount = facilitator
      .getRequests()
      .filter((r) => r.endpoint === "verify").length;

    const res = await request(app).get(`/resources/${resourceId}`);

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      error: "price_mismatch",
      resourceId,
    });

    // Facilitator must never be invoked for mismatched prices
    const afterVerifyCount = facilitator
      .getRequests()
      .filter((r) => r.endpoint === "verify").length;
    expect(afterVerifyCount).toBe(beforeVerifyCount);
    expect(store.payments).toHaveLength(0);
  });

  it("rejects payments when buyer has insufficient funds", async () => {
    const { resourceId } = await publishAndVerifyResource({ price: "2.00", type: "link" });
    const challengeRes = await request(app).get(`/resources/${resourceId}`);
    expect(challengeRes.status).toBe(402);

    facilitator.setScenario("insufficient_funds");

    const signedHeader = buildSignedPaymentHeader(
      challengeRes.headers["payment-required"] as string,
      { payer: BUYER_WALLET, nonce: "insufficient-funds-nonce" },
    );

    const paidRes = await request(app)
      .get(`/resources/${resourceId}`)
      .set("payment-signature", signedHeader);

    expect(paidRes.status).toBe(402);
    expect(paidRes.body?.url).toBeUndefined();
    expect(store.payments).toHaveLength(0);
  });

  it("rejects payments with expired authorizations", async () => {
    const { resourceId } = await publishAndVerifyResource({ price: "1.00", type: "link" });
    const challengeRes = await request(app).get(`/resources/${resourceId}`);
    expect(challengeRes.status).toBe(402);

    const expiredHeader = buildSignedPaymentHeader(
      challengeRes.headers["payment-required"] as string,
      {
        payer: BUYER_WALLET,
        nonce: "expired-nonce-1",
        expiresAt: Math.floor(Date.now() / 1000) - 60, // already expired
      },
    );

    const paidRes = await request(app)
      .get(`/resources/${resourceId}`)
      .set("payment-signature", expiredHeader);

    expect(paidRes.status).toBe(402);
    expect(paidRes.body?.url).toBeUndefined();
    expect(store.payments).toHaveLength(0);
  });

  it("rejects duplicate payment replay after a successful settlement", async () => {
    const { resourceId } = await publishAndVerifyResource({ price: "0.75", type: "link" });
    const challengeRes = await request(app).get(`/resources/${resourceId}`);
    expect(challengeRes.status).toBe(402);

    const signedHeader = buildSignedPaymentHeader(
      challengeRes.headers["payment-required"] as string,
      { payer: BUYER_WALLET, nonce: "replay-once-nonce" },
    );

    // First attempt succeeds and settles
    const firstRes = await request(app)
      .get(`/resources/${resourceId}`)
      .set("payment-signature", signedHeader);
    expect(firstRes.status).toBe(200);
    expect(firstRes.body.url).toBe("https://example.com/premium-report");
    expect(store.payments).toHaveLength(1);

    // Exact replay of the same payment authorization must be refused
    const replayRes = await request(app)
      .get(`/resources/${resourceId}`)
      .set("payment-signature", signedHeader);
    expect(replayRes.status).toBe(402);
    expect(replayRes.body?.url).toBeUndefined();
    expect(store.payments).toHaveLength(1);
  });

  it("handles facilitator 500 errors without delivering content or persisting receipts", async () => {
    const { resourceId } = await publishAndVerifyResource({ price: "1.00", type: "link" });
    const challengeRes = await request(app).get(`/resources/${resourceId}`);
    expect(challengeRes.status).toBe(402);

    facilitator.enqueueVerifyScenario("facilitator_500");

    const signedHeader = buildSignedPaymentHeader(
      challengeRes.headers["payment-required"] as string,
      { payer: BUYER_WALLET, nonce: "facilitator-500-nonce" },
    );

    const errorRes = await request(app)
      .get(`/resources/${resourceId}`)
      .set("payment-signature", signedHeader);

    expect(errorRes.status).toBeGreaterThanOrEqual(500);
    expect(errorRes.body?.url).toBeUndefined();
    expect(store.payments).toHaveLength(0);
  });

  it("recovers cleanly after a transient facilitator timeout on retry", async () => {
    const { resourceId } = await publishAndVerifyResource({ price: "1.25", type: "link" });
    const challengeRes = await request(app).get(`/resources/${resourceId}`);
    expect(challengeRes.status).toBe(402);

    // Exceed HTTPFacilitatorClient's 300ms timeout on the first verify call only
    facilitator.setTimeoutDelayMs(450);
    facilitator.enqueueVerifyScenario("timeout");

    const signedHeader = buildSignedPaymentHeader(
      challengeRes.headers["payment-required"] as string,
      { payer: BUYER_WALLET, nonce: "timeout-recovery-nonce" },
    );

    // First attempt times out -> server returns 5xx and does not persist payment
    const timedOutRes = await request(app)
      .get(`/resources/${resourceId}`)
      .set("payment-signature", signedHeader);
    expect(timedOutRes.status).toBeGreaterThanOrEqual(500);
    expect(store.payments).toHaveLength(0);

    // Retry with the same authorization succeeds once facilitator responds normally
    const recoveredRes = await request(app)
      .get(`/resources/${resourceId}`)
      .set("payment-signature", signedHeader);
    expect(recoveredRes.status).toBe(200);
    expect(recoveredRes.body.url).toBe("https://example.com/premium-report");
    expect(recoveredRes.body.receipt.paymentId).toBeTruthy();
    expect(store.payments).toHaveLength(1);

    // Receipt endpoint confirms settlement persisted after recovery
    const receiptRes = await request(app).get(
      `/payments/${recoveredRes.body.receipt.paymentId}/receipt`,
    );
    expect(receiptRes.status).toBe(200);
    expect(receiptRes.body.payerAddress).toBe(BUYER_WALLET);
    expect(receiptRes.body.amount).toBe("1.25");
  });
});
