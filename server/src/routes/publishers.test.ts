import { describe, it, expect, beforeEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import { createHash } from "node:crypto";
import { averageStroops, resolvePaymentStroops } from "../utils/usdc.js";

const { PUBLISHERS_MARKER, RESOURCES_MARKER, PAYMENTS_MARKER } = vi.hoisted(() => ({
  PUBLISHERS_MARKER: {
    __table: "publishers",
    id: "publishers.id",
    name: "publishers.name",
    email: "publishers.email",
    walletAddress: "publishers.wallet_address",
    apiKeyHash: "publishers.api_key_hash",
    createdAt: "publishers.created_at",
  },
  RESOURCES_MARKER: {
    __table: "resources",
    id: "resources.id",
    publisherId: "resources.publisher_id",
    title: "resources.title",
    price: "resources.price",
    verificationStatus: "resources.verification_status",
    listed: "resources.listed",
    createdAt: "resources.created_at",
  },
  PAYMENTS_MARKER: {
    __table: "payments",
    id: "payments.id",
    resourceId: "payments.resource_id",
    payerAddress: "payments.payer_address",
    recipientAddress: "payments.recipient_address",
    amount: "payments.amount",
    amountStroops: "payments.amount_stroops",
    paidAt: "payments.paid_at",
  },
}));

vi.mock("../db/schema.js", () => ({
  publishers: PUBLISHERS_MARKER,
  resources: RESOURCES_MARKER,
  payments: PAYMENTS_MARKER,
}));

// apiKeyAuth matches by sha256(key); precompute so tests can supply a known key/hash pair.
const VALID_API_KEY = "mv_test-key";
const VALID_API_KEY_HASH = createHash("sha256").update(VALID_API_KEY).digest("hex");

const authedPublisher = {
  id: "pub-1",
  name: "Alice",
  email: "alice@example.com",
  walletAddress: "GALICE",
  apiKeyHash: VALID_API_KEY_HASH,
  createdAt: new Date("2026-01-01"),
};

let publishersLookupRows: Array<typeof authedPublisher>;
let resourcesRows: any[];
let paymentsRows: any[];
let leaderboardPublisherRows: any[];
let leaderboardRevenueRows: any[];

function simulateAnalyticsPaymentAggregates() {
  const activeWallet = publishersLookupRows[0]?.walletAddress;
  const resourceIds = new Set(resourcesRows.map((r) => r.id));
  const grouped = new Map<string, { count: number; totalStroops: bigint }>();

  for (const p of paymentsRows) {
    if (!resourceIds.has(p.resourceId)) continue;
    if (activeWallet && p.recipientAddress !== activeWallet) continue;
    const stroops = resolvePaymentStroops(p);
    const prev = grouped.get(p.resourceId) ?? { count: 0, totalStroops: 0n };
    grouped.set(p.resourceId, {
      count: prev.count + 1,
      totalStroops: prev.totalStroops + stroops,
    });
  }

  return Array.from(grouped.entries()).map(([resourceId, { count, totalStroops }]) => ({
    resourceId,
    totalSales: count,
    totalEarnedStroops: totalStroops.toString(),
    averageSaleStroops: averageStroops(totalStroops, count).toString(),
  }));
}

function simulateAnalyticsRecentPayments() {
  const activeWallet = publishersLookupRows[0]?.walletAddress;
  const resourceIds = new Set(resourcesRows.map((r) => r.id));
  return paymentsRows
    .filter((p) => resourceIds.has(p.resourceId) && (!activeWallet || p.recipientAddress === activeWallet))
    .slice()
    .sort((a, b) => new Date(b.paidAt).getTime() - new Date(a.paidAt).getTime());
}

vi.mock("../db/client.js", () => ({
  db: {
    select: (_cols: unknown) => ({
      from: (table: unknown) => {
        if (table === PUBLISHERS_MARKER) {
          return {
            where: () => Promise.resolve(publishersLookupRows),
            leftJoin: () => ({
              groupBy: () => Promise.resolve(leaderboardPublisherRows),
            }),
          };
        }
        if (table === RESOURCES_MARKER) {
          return { where: () => Promise.resolve(resourcesRows) };
        }
        if (table === PAYMENTS_MARKER) {
          return {
            where: () => ({
              groupBy: () => Promise.resolve(simulateAnalyticsPaymentAggregates()),
              orderBy: () => Promise.resolve(simulateAnalyticsRecentPayments()),
            }),
            innerJoin: () => ({
              innerJoin: () => ({
                groupBy: () => ({
                  orderBy: () => Promise.resolve(leaderboardRevenueRows),
                }),
              }),
            }),
          };
        }
        throw new Error("unexpected table in select().from()");
      },
    }),
  },
}));

vi.mock("../config.js", () => ({
  config: { BASE_URL: "http://localhost:4021" },
}));

const { mockRegisterPublisher, mockGetPublisherResources } = vi.hoisted(() => ({
  mockRegisterPublisher: vi.fn(),
  mockGetPublisherResources: vi.fn(),
}));

vi.mock("../services/publisherService.js", () => ({
  registerPublisher: mockRegisterPublisher,
  getPublisherResources: mockGetPublisherResources,
}));

import publisherRouter from "./publishers.js";

function createTestApp() {
  const app = express();
  app.use(express.json());
  app.use(publisherRouter);
  return app;
}

describe("POST /publishers — registration (#294)", () => {
  beforeEach(() => {
    mockRegisterPublisher.mockReset();
  });

  it("registers a publisher and returns the one-time API key", async () => {
    mockRegisterPublisher.mockResolvedValue({
      publisher: {
        id: "pub-1",
        name: "Alice",
        email: "alice@example.com",
        walletAddress: "GALICE",
        createdAt: new Date("2026-01-01"),
      },
      apiKey: "mv_freshkey",
    });

    const res = await request(createTestApp()).post("/publishers").send({
      name: "Alice",
      email: "alice@example.com",
      walletAddress: "GALICE",
    });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      id: "pub-1",
      name: "Alice",
      email: "alice@example.com",
      walletAddress: "GALICE",
      apiKey: "mv_freshkey",
    });
    expect(mockRegisterPublisher).toHaveBeenCalledWith({
      name: "Alice",
      email: "alice@example.com",
      walletAddress: "GALICE",
    });
  });

  it("returns 400 for an invalid email", async () => {
    const res = await request(createTestApp()).post("/publishers").send({
      name: "Alice",
      email: "not-an-email",
      walletAddress: "GALICE",
    });

    expect(res.status).toBe(400);
    expect(mockRegisterPublisher).not.toHaveBeenCalled();
  });

  it("returns 400 when a required field is missing", async () => {
    const res = await request(createTestApp()).post("/publishers").send({
      email: "alice@example.com",
      walletAddress: "GALICE",
    });

    expect(res.status).toBe(400);
    expect(mockRegisterPublisher).not.toHaveBeenCalled();
  });

  it("returns 400 for unexpected extra fields (strict schema)", async () => {
    const res = await request(createTestApp()).post("/publishers").send({
      name: "Alice",
      email: "alice@example.com",
      walletAddress: "GALICE",
      isAdmin: true,
    });

    expect(res.status).toBe(400);
    expect(mockRegisterPublisher).not.toHaveBeenCalled();
  });

  it("returns 409 when the email is already registered", async () => {
    mockRegisterPublisher.mockRejectedValue(
      new Error("duplicate key value violates unique constraint"),
    );

    const res = await request(createTestApp()).post("/publishers").send({
      name: "Alice",
      email: "alice@example.com",
      walletAddress: "GALICE",
    });

    expect(res.status).toBe(409);
    expect(res.body.error).toBe("Email already registered");
  });

  it("rethrows unexpected errors from the service", async () => {
    mockRegisterPublisher.mockRejectedValue(new Error("database is down"));

    const res = await request(createTestApp()).post("/publishers").send({
      name: "Alice",
      email: "alice@example.com",
      walletAddress: "GALICE",
    });

    expect(res.status).toBe(500);
  });
});

describe("GET /publishers/me — auth enforcement (#294)", () => {
  beforeEach(() => {
    publishersLookupRows = [];
  });

  it("returns 401 when the x-api-key header is missing", async () => {
    const res = await request(createTestApp()).get("/publishers/me");

    expect(res.status).toBe(401);
    expect(res.body.error).toBe("Missing x-api-key header");
  });

  it("returns 401 when the API key does not match any publisher", async () => {
    publishersLookupRows = [];

    const res = await request(createTestApp())
      .get("/publishers/me")
      .set("x-api-key", "mv_wrong-key");

    expect(res.status).toBe(401);
    expect(res.body.error).toBe("Invalid API key");
  });

  it("returns the publisher profile for a valid API key", async () => {
    publishersLookupRows = [authedPublisher];

    const res = await request(createTestApp())
      .get("/publishers/me")
      .set("x-api-key", VALID_API_KEY);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: "pub-1",
      name: "Alice",
      email: "alice@example.com",
      walletAddress: "GALICE",
    });
  });
});

describe("GET /publishers/me/resources — auth + happy path (#294)", () => {
  beforeEach(() => {
    publishersLookupRows = [authedPublisher];
    mockGetPublisherResources.mockReset();
  });

  it("returns 401 without a valid API key", async () => {
    publishersLookupRows = [];

    const res = await request(createTestApp())
      .get("/publishers/me/resources")
      .set("x-api-key", "mv_wrong-key");

    expect(res.status).toBe(401);
    expect(mockGetPublisherResources).not.toHaveBeenCalled();
  });

  it("returns the authenticated publisher's resources", async () => {
    mockGetPublisherResources.mockResolvedValue([{ id: "res-1", title: "Doc" }]);

    const res = await request(createTestApp())
      .get("/publishers/me/resources")
      .set("x-api-key", VALID_API_KEY);

    expect(res.status).toBe(200);
    expect(res.body).toEqual([{ id: "res-1", title: "Doc" }]);
    expect(mockGetPublisherResources).toHaveBeenCalledWith("pub-1");
  });
});

describe("GET /publishers/me/analytics — auth + exact stroop aggregation (#294, #361)", () => {
  beforeEach(() => {
    publishersLookupRows = [authedPublisher];
    resourcesRows = [];
    paymentsRows = [];
  });

  it("returns 401 without a valid API key", async () => {
    publishersLookupRows = [];

    const res = await request(createTestApp())
      .get("/publishers/me/analytics")
      .set("x-api-key", "mv_wrong-key");

    expect(res.status).toBe(401);
  });

  it("returns zeroed summary when the publisher has no resources", async () => {
    const res = await request(createTestApp())
      .get("/publishers/me/analytics")
      .set("x-api-key", VALID_API_KEY);

    expect(res.status).toBe(200);
    expect(res.body.summary).toMatchObject({
      totalEarned: "0.0000",
      totalEarnedStroops: "0",
      averageSaleAmount: "0.0000",
      averageSaleStroops: "0",
      totalSales: 0,
      totalResources: 0,
      listedResources: 0,
    });
    expect(res.body.resources).toEqual([]);
  });

  it("aggregates earnings only from payments paid to the publisher's own wallet (backward compatible with legacy rows)", async () => {
    resourcesRows = [
      {
        id: "res-1",
        title: "Doc",
        price: "5.00",
        verificationStatus: "verified",
        listed: true,
        createdAt: new Date("2026-01-01"),
      },
    ];
    paymentsRows = [
      {
        id: "pay-1",
        resourceId: "res-1",
        payerAddress: "GBUYER",
        recipientAddress: "GALICE",
        amount: "5.00",
        paidAt: new Date("2026-01-02"),
      },
      {
        id: "pay-2",
        resourceId: "res-1",
        payerAddress: "GBUYER2",
        recipientAddress: "GSOMEONE_ELSE",
        amount: "99.00",
        paidAt: new Date("2026-01-03"),
      },
    ];

    const res = await request(createTestApp())
      .get("/publishers/me/analytics")
      .set("x-api-key", VALID_API_KEY);

    expect(res.status).toBe(200);
    expect(res.body.summary.totalEarned).toBe("5.0000");
    expect(res.body.summary.totalEarnedStroops).toBe("50000000");
    expect(res.body.summary.totalSales).toBe(1);
    expect(res.body.resources).toHaveLength(1);
    expect(res.body.resources[0]).toMatchObject({
      id: "res-1",
      totalSales: 1,
      totalEarned: "5.0000",
      totalEarnedStroops: "50000000",
    });
  });

  it("sums 10,000 fractional 0.0000001 USDC payments with zero float drift", async () => {
    resourcesRows = [
      {
        id: "res-micro",
        title: "Micro Asset",
        price: "0.0000001",
        verificationStatus: "verified",
        listed: true,
        createdAt: new Date("2026-01-01"),
      },
    ];
    paymentsRows = Array.from({ length: 10_000 }, (_, i) => ({
      id: `pay-${i}`,
      resourceId: "res-micro",
      payerAddress: "GBUYER",
      recipientAddress: "GALICE",
      amount: "0.0000001",
      amountStroops: 1n,
      paidAt: new Date(1_700_000_000_000 + i),
    }));

    const res = await request(createTestApp())
      .get("/publishers/me/analytics")
      .set("x-api-key", VALID_API_KEY);

    expect(res.status).toBe(200);
    expect(res.body.summary.totalSales).toBe(10_000);
    expect(res.body.summary.totalEarnedStroops).toBe("10000");
    expect(res.body.summary.totalEarned).toBe("0.0010");
    expect(res.body.summary.averageSaleStroops).toBe("1");
    expect(res.body.summary.averageSaleAmount).toBe("0.0000001");
    expect(res.body.resources[0]).toMatchObject({
      id: "res-micro",
      totalSales: 10_000,
      totalEarned: "0.0010",
      totalEarnedStroops: "10000",
    });
    expect(res.body.resources[0].recentPayments).toHaveLength(5);
  });

  it("preserves exact 1-stroop and >53-bit 64-bit sums without IEEE-754 rounding loss", async () => {
    resourcesRows = [
      {
        id: "res-1stroop",
        title: "Single Stroop",
        price: "0.0000001",
        verificationStatus: "verified",
        listed: true,
        createdAt: new Date("2026-01-01"),
      },
      {
        id: "res-whale",
        title: "Whale Dataset",
        price: "9007199254.7409930",
        verificationStatus: "verified",
        listed: true,
        createdAt: new Date("2026-01-02"),
      },
    ];
    paymentsRows = [
      {
        id: "pay-tiny",
        resourceId: "res-1stroop",
        payerAddress: "GBUYER1",
        recipientAddress: "GALICE",
        amount: "0.0000001",
        amountStroops: 1n,
        paidAt: new Date("2026-01-02"),
      },
      {
        id: "pay-whale",
        resourceId: "res-whale",
        payerAddress: "GBUYER2",
        recipientAddress: "GALICE",
        amount: "9007199254.740993",
        amountStroops: 90_071_992_547_409_930n,
        paidAt: new Date("2026-01-03"),
      },
    ];

    const res = await request(createTestApp())
      .get("/publishers/me/analytics")
      .set("x-api-key", VALID_API_KEY);

    expect(res.status).toBe(200);
    // 90071992547409930 + 1 = 90071992547409931 (exceeds Number.MAX_SAFE_INTEGER 9007199254740991!)
    expect(res.body.summary.totalEarnedStroops).toBe("90071992547409931");
    expect(res.body.summary.totalEarned).toBe("9007199254.7409931");
    expect(res.body.resources[0]).toMatchObject({
      id: "res-1stroop",
      totalEarned: "0.0000001",
      totalEarnedStroops: "1",
    });
    expect(res.body.resources[1]).toMatchObject({
      id: "res-whale",
      totalEarned: "9007199254.740993",
      totalEarnedStroops: "90071992547409930",
    });
  });
});

describe("GET /publishers/leaderboard — exact integer stroop ranking (#361)", () => {
  beforeEach(() => {
    leaderboardPublisherRows = [];
    leaderboardRevenueRows = [];
  });

  it("ranks creators by exact bigint stroops even when totals differ by 1 stroop above 2^53", async () => {
    leaderboardPublisherRows = [
      {
        id: "pub-lower",
        name: "Lower Whale",
        walletAddress: "GLOWER",
        joinedAt: new Date("2026-01-01"),
        totalResources: 2,
        listedResources: 2,
        verifiedResources: 2,
      },
      {
        id: "pub-higher",
        name: "Higher Whale",
        walletAddress: "GHIGHER",
        joinedAt: new Date("2026-01-02"),
        totalResources: 1,
        listedResources: 1,
        verifiedResources: 1,
      },
      {
        id: "pub-zero",
        name: "New Creator",
        walletAddress: "GNEW",
        joinedAt: new Date("2026-01-03"),
        totalResources: 0,
        listedResources: 0,
        verifiedResources: 0,
      },
    ];
    leaderboardRevenueRows = [
      {
        publisherId: "pub-lower",
        totalSales: 2,
        totalEarnedStroops: "90071992547409930",
        averageSaleStroops: "45035996273704965",
      },
      {
        publisherId: "pub-higher",
        totalSales: 2,
        totalEarnedStroops: "90071992547409931",
        averageSaleStroops: "45035996273704966",
      },
    ];

    const res = await request(createTestApp()).get("/publishers/leaderboard");

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(3);
    expect(res.body[0]).toMatchObject({
      id: "pub-higher",
      totalEarned: "9007199254.7409931",
      totalEarnedStroops: "90071992547409931",
      totalSales: 2,
    });
    expect(res.body[1]).toMatchObject({
      id: "pub-lower",
      totalEarned: "9007199254.740993",
      totalEarnedStroops: "90071992547409930",
      totalSales: 2,
    });
    expect(res.body[2]).toMatchObject({
      id: "pub-zero",
      totalEarned: "0.0000",
      totalEarnedStroops: "0",
      totalSales: 0,
    });
  });
});
