import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const mockConfig = vi.hoisted(() => ({
  ADMIN_TOKEN: "secret-admin-token" as string | undefined,
  RECONCILIATION_WINDOW_HOURS: 24,
  RECONCILIATION_RPC_CONCURRENCY: 5,
}));

vi.mock("../config.js", () => ({
  config: mockConfig,
}));

vi.mock("../db/client.js", () => ({
  db: {},
}));

vi.mock("./registryClient.js", () => ({
  getPaymentReceipt: vi.fn(),
  getPaymentReceiptByPair: vi.fn(),
  getPurchaseReceiptAnchor: vi.fn(),
  getResource: vi.fn(),
}));

vi.mock("../lib/logger.js", () => ({
  getLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

import {
  reconcileReceipts,
  runWithConcurrency,
  __resetReconciliationState,
  type PaymentRecord,
  type ReconciliationDeps,
} from "./reconciliationService.js";
import { metricsRegistry } from "../lib/metrics.js";
import adminRouter from "../routes/admin.js";

function makePayment(overrides: Partial<PaymentRecord> = {}): PaymentRecord {
  return {
    id: "pay-1",
    resourceId: "res-1",
    payerAddress: "GBUYER1",
    recipientAddress: "GCREATOR1",
    amount: "1.50",
    paidAt: new Date("2026-06-01T12:00:00.000Z"),
    ...overrides,
  };
}

function makeDeps(overrides: Partial<ReconciliationDeps> = {}): ReconciliationDeps {
  return {
    fetchPaymentsPage: vi.fn(async () => []),
    findPaymentsByIds: vi.fn(async () => []),
    findPaymentByResourceAndPayer: vi.fn(async () => null),
    getPurchaseReceipt: vi.fn(async (resourceId, buyer) => ({
      resource_id: resourceId,
      buyer,
      receipt_hash: "txhash-1",
      ledger: 1000,
    })),
    getPayment: vi.fn(async (receiptId) => ({
      receipt_id: receiptId,
      resource_id: "res-1",
      payer: "GBUYER1",
      amount: 15_000_000n, // 1.50 USDC in stroops
      tx_hash: "txhash-1",
      ledger: 1000,
      recorded_at: 1000,
      state: { tag: "Settled" as const, values: undefined as unknown as void },
    })),
    getPaymentByPair: vi.fn(async () => null),
    getResource: vi.fn(async (id) => ({
      id,
      creator: "GCREATOR1",
    })),
    now: () => new Date("2026-06-01T13:00:00.000Z"),
    ...overrides,
  };
}

describe("reconcileReceipts (#365)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetReconciliationState();
  });

  it("reports zero discrepancies when Postgres payments match on-chain anchors and receipts", async () => {
    const payment = makePayment();
    const deps = makeDeps({
      fetchPaymentsPage: vi.fn(async () => [payment]),
    });

    const report = await reconcileReceipts({ deps });

    expect(report.summary).toEqual({
      totalChecked: 1,
      inSync: 1,
      discrepancyCount: 0,
      byKind: {
        missing_onchain_anchor: 0,
        amount_mismatch: 0,
        recipient_mismatch: 0,
        orphan_onchain_receipt: 0,
      },
    });
    expect(report.discrepancies).toHaveLength(0);
  });

  it("classifies missing_onchain_anchor when get_purchase_receipt returns null", async () => {
    const payment = makePayment({ id: "pay-missing", resourceId: "res-1", payerAddress: "GBUYER2" });
    const deps = makeDeps({
      fetchPaymentsPage: vi.fn(async () => [payment]),
      getPurchaseReceipt: vi.fn(async () => null),
      getPayment: vi.fn(async () => null),
      getPaymentByPair: vi.fn(async () => null),
    });

    const report = await reconcileReceipts({ deps });

    expect(report.summary.byKind.missing_onchain_anchor).toBe(1);
    expect(report.summary.inSync).toBe(0);
    expect(report.discrepancies[0]).toMatchObject({
      kind: "missing_onchain_anchor",
      paymentId: "pay-missing",
      resourceId: "res-1",
      payerAddress: "GBUYER2",
      dbAmount: "1.50",
    });
  });

  it("classifies amount_mismatch when on-chain payment amount differs from Postgres amount", async () => {
    const payment = makePayment({ id: "pay-amt", amount: "2.50" });
    const deps = makeDeps({
      fetchPaymentsPage: vi.fn(async () => [payment]),
      getPayment: vi.fn(async (receiptId) => ({
        receipt_id: receiptId,
        resource_id: "res-1",
        payer: "GBUYER1",
        amount: 10_000_000n, // 1.00 USDC vs 2.50 USDC in DB
        tx_hash: "tx-amt",
        ledger: 1010,
        recorded_at: 1010,
        state: { tag: "Settled" as const, values: undefined as unknown as void },
      })),
    });

    const report = await reconcileReceipts({ deps });

    expect(report.summary.byKind.amount_mismatch).toBe(1);
    expect(report.discrepancies[0]).toMatchObject({
      kind: "amount_mismatch",
      paymentId: "pay-amt",
      dbAmount: "2.50",
      onChainAmount: "1.0000000",
    });
  });

  it("classifies recipient_mismatch when on-chain resource creator differs from DB recipient", async () => {
    const payment = makePayment({
      id: "pay-rcpt",
      recipientAddress: "GWRONG_RECIPIENT",
    });
    const deps = makeDeps({
      fetchPaymentsPage: vi.fn(async () => [payment]),
      getResource: vi.fn(async (id) => ({
        id,
        creator: "GTRUE_CREATOR",
      })),
    });

    const report = await reconcileReceipts({ deps });

    expect(report.summary.byKind.recipient_mismatch).toBe(1);
    expect(report.discrepancies[0]).toMatchObject({
      kind: "recipient_mismatch",
      paymentId: "pay-rcpt",
      dbRecipient: "GWRONG_RECIPIENT",
      onChainRecipient: "GTRUE_CREATOR",
    });
  });

  it("classifies orphan_onchain_receipt when an on-chain receipt has no matching Postgres payment", async () => {
    const deps = makeDeps({
      fetchPaymentsPage: vi.fn(async () => []),
      findPaymentsByIds: vi.fn(async () => []),
      findPaymentByResourceAndPayer: vi.fn(async () => null),
    });

    const report = await reconcileReceipts({
      deps,
      onChainReceipts: [
        {
          receiptId: "rcpt-orphan-1",
          resourceId: "res-orphan",
          payerAddress: "GORPHAN_BUYER",
          amountStroops: 5_000_000n,
          txHash: "tx-orphan",
        },
      ],
    });

    expect(report.summary.byKind.orphan_onchain_receipt).toBe(1);
    expect(report.discrepancies[0]).toMatchObject({
      kind: "orphan_onchain_receipt",
      receiptId: "rcpt-orphan-1",
      resourceId: "res-orphan",
      payerAddress: "GORPHAN_BUYER",
      onChainAmount: "0.5000000",
    });
  });

  it("supports bounded pagination without full-table scans", async () => {
    const allPayments = Array.from({ length: 5 }, (_, i) =>
      makePayment({ id: `pay-${i}`, payerAddress: `GBUYER_${i}` }),
    );
    const fetchPaymentsPage = vi.fn(
      async ({ limit, offset }: { limit: number; offset: number }) =>
        allPayments.slice(offset, offset + limit),
    );
    const deps = makeDeps({ fetchPaymentsPage });

    const report = await reconcileReceipts({
      deps,
      pageSize: 2,
      maxPayments: 3,
      offset: 0,
    });

    expect(report.pagination).toMatchObject({
      offset: 0,
      pageSize: 2,
      maxPayments: 3,
      scanned: 3,
      pagesScanned: 2,
      hasMore: true,
      nextOffset: 3,
    });
    expect(fetchPaymentsPage).toHaveBeenCalledTimes(2);
  });

  it("enforces the RPC concurrency cap across Soroban calls", async () => {
    const items = Array.from({ length: 12 }, (_, i) => i);
    let active = 0;
    let maxObserved = 0;

    const results = await runWithConcurrency(items, 3, async (item) => {
      active++;
      maxObserved = Math.max(maxObserved, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return item * 2;
    });

    expect(maxObserved).toBeLessThanOrEqual(3);
    expect(results).toEqual(items.map((i) => i * 2));
  });

  it("updates Prometheus discrepancy gauges after running reconciliation", async () => {
    const deps = makeDeps({
      fetchPaymentsPage: vi.fn(async () => [makePayment({ id: "pay-prom" })]),
      getPurchaseReceipt: vi.fn(async () => null),
    });

    await reconcileReceipts({ deps });

    const metricsOutput = await metricsRegistry.metrics();
    expect(metricsOutput).toContain('reconciliation_discrepancies{kind="missing_onchain_anchor"} 1');
    expect(metricsOutput).toContain('reconciliation_discrepancies{kind="amount_mismatch"} 0');
    expect(metricsOutput).toContain("reconciliation_checked_payments 1");
  });
});

describe("GET /admin/reconciliation/report (#365)", () => {
  function createAdminTestApp() {
    const app = express();
    app.use(express.json());
    app.use(adminRouter);
    return app;
  }

  beforeEach(() => {
    mockConfig.ADMIN_TOKEN = "secret-admin-token";
  });

  it("returns 404 when ADMIN_TOKEN is not configured", async () => {
    mockConfig.ADMIN_TOKEN = undefined;

    const res = await request(createAdminTestApp()).get("/admin/reconciliation/report");

    expect(res.status).toBe(404);
  });

  it("returns 401 when auth token is missing or invalid", async () => {
    const app = createAdminTestApp();

    const missing = await request(app).get("/admin/reconciliation/report");
    expect(missing.status).toBe(401);

    const invalid = await request(app)
      .get("/admin/reconciliation/report")
      .set("Authorization", "Bearer wrong-token");
    expect(invalid.status).toBe(401);
  });

  it("returns 400 for invalid query parameters", async () => {
    const res = await request(createAdminTestApp())
      .get("/admin/reconciliation/report?rpcConcurrency=999")
      .set("Authorization", "Bearer secret-admin-token");

    expect(res.status).toBe(400);
  });
});
