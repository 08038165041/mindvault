import { and, desc, eq, gte, inArray, lte } from "drizzle-orm";
import { db } from "../db/client.js";
import { payments } from "../db/schema.js";
import { getLogger } from "../lib/logger.js";
import {
  reconciliationCheckedPayments,
  reconciliationDiscrepancies,
  reconciliationLastRunTimestamp,
} from "../lib/metrics.js";
import { normalizeUsdcPrice, stroopsToUsdc } from "../lib/stellarRegistry.js";
import {
  getPaymentReceipt,
  getPaymentReceiptByPair,
  getPurchaseReceiptAnchor,
  getResource,
  type PaymentReceipt,
  type PurchaseReceiptAnchor,
  type Resource,
} from "./registryClient.js";

export const DISCREPANCY_KINDS = [
  "missing_onchain_anchor",
  "amount_mismatch",
  "recipient_mismatch",
  "orphan_onchain_receipt",
] as const;

export type DiscrepancyKind = (typeof DISCREPANCY_KINDS)[number];

export interface PaymentRecord {
  id: string;
  resourceId: string;
  payerAddress: string;
  recipientAddress: string;
  amount: string;
  paidAt: Date;
}

export interface OnChainReceiptCandidate {
  receiptId?: string;
  resourceId: string;
  payerAddress: string;
  amountStroops?: bigint;
  recipientAddress?: string;
  txHash?: string;
  ledger?: number;
}

export interface ReconciliationDiscrepancy {
  kind: DiscrepancyKind;
  paymentId?: string;
  receiptId?: string;
  resourceId: string;
  payerAddress: string;
  dbAmount?: string;
  onChainAmount?: string;
  dbRecipient?: string;
  onChainRecipient?: string;
  details: string;
}

export interface ReconciliationReport {
  runAt: string;
  windowStart: string;
  windowEnd: string;
  pagination: {
    offset: number;
    pageSize: number;
    maxPayments: number;
    scanned: number;
    pagesScanned: number;
    hasMore: boolean;
    nextOffset: number | null;
  };
  rpcStats: {
    concurrencyCap: number;
    totalCalls: number;
  };
  summary: {
    totalChecked: number;
    inSync: number;
    discrepancyCount: number;
    byKind: Record<DiscrepancyKind, number>;
  };
  discrepancies: ReconciliationDiscrepancy[];
}

export interface ReconciliationDeps {
  fetchPaymentsPage: (params: {
    windowStart: Date;
    windowEnd: Date;
    limit: number;
    offset: number;
  }) => Promise<PaymentRecord[]>;
  findPaymentsByIds: (ids: string[]) => Promise<PaymentRecord[]>;
  findPaymentByResourceAndPayer: (
    resourceId: string,
    payerAddress: string,
  ) => Promise<PaymentRecord | null>;
  getPurchaseReceipt: (
    resourceId: string,
    buyer: string,
  ) => Promise<PurchaseReceiptAnchor | null>;
  getPayment: (receiptId: string) => Promise<PaymentReceipt | null>;
  getPaymentByPair: (resourceId: string, payer: string) => Promise<PaymentReceipt | null>;
  getResource: (resourceId: string) => Promise<Pick<Resource, "id" | "creator"> | null>;
  fetchOnChainReceiptsInWindow?: (params: {
    windowStart: Date;
    windowEnd: Date;
  }) => Promise<OnChainReceiptCandidate[]>;
  now?: () => Date;
}

export interface ReconciliationOptions {
  windowStart?: Date;
  windowEnd?: Date;
  windowHours?: number;
  pageSize?: number;
  maxPayments?: number;
  offset?: number;
  rpcConcurrency?: number;
  onChainReceipts?: OnChainReceiptCandidate[];
  deps?: Partial<ReconciliationDeps>;
}

const DEFAULT_WINDOW_HOURS = 24;
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;
const DEFAULT_MAX_PAYMENTS = 500;
const MAX_PAYMENTS_CAP = 2_000;
const DEFAULT_RPC_CONCURRENCY = 5;
const MAX_RPC_CONCURRENCY = 20;

const defaultDeps: ReconciliationDeps = {
  async fetchPaymentsPage({ windowStart, windowEnd, limit, offset }) {
    return db
      .select({
        id: payments.id,
        resourceId: payments.resourceId,
        payerAddress: payments.payerAddress,
        recipientAddress: payments.recipientAddress,
        amount: payments.amount,
        paidAt: payments.paidAt,
      })
      .from(payments)
      .where(and(gte(payments.paidAt, windowStart), lte(payments.paidAt, windowEnd)))
      .orderBy(desc(payments.paidAt), desc(payments.id))
      .limit(limit)
      .offset(offset);
  },

  async findPaymentsByIds(ids) {
    if (ids.length === 0) return [];
    return db
      .select({
        id: payments.id,
        resourceId: payments.resourceId,
        payerAddress: payments.payerAddress,
        recipientAddress: payments.recipientAddress,
        amount: payments.amount,
        paidAt: payments.paidAt,
      })
      .from(payments)
      .where(inArray(payments.id, ids));
  },

  async findPaymentByResourceAndPayer(resourceId, payerAddress) {
    const rows = await db
      .select({
        id: payments.id,
        resourceId: payments.resourceId,
        payerAddress: payments.payerAddress,
        recipientAddress: payments.recipientAddress,
        amount: payments.amount,
        paidAt: payments.paidAt,
      })
      .from(payments)
      .where(and(eq(payments.payerAddress, payerAddress), eq(payments.resourceId, resourceId)))
      .limit(1);
    return rows[0] ?? null;
  },

  getPurchaseReceipt: (resourceId, buyer) => getPurchaseReceiptAnchor(resourceId, buyer),
  getPayment: (receiptId) => getPaymentReceipt(receiptId),
  getPaymentByPair: (resourceId, payer) => getPaymentReceiptByPair(resourceId, payer),
  getResource: (resourceId) => getResource(resourceId),
};

/**
 * Bounded-concurrency worker pool to stay within Soroban RPC rate limits.
 */
export async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const cap = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function runWorker(): Promise<void> {
    while (true) {
      const idx = nextIndex++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx], idx);
    }
  }

  await Promise.all(Array.from({ length: cap }, () => runWorker()));
  return results;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function safeNormalizeUsdc(amount: string): string | null {
  try {
    return normalizeUsdcPrice(amount);
  } catch {
    return null;
  }
}

function updatePrometheusMetrics(report: ReconciliationReport): void {
  for (const kind of DISCREPANCY_KINDS) {
    reconciliationDiscrepancies.set({ kind }, report.summary.byKind[kind]);
  }
  reconciliationCheckedPayments.set(report.summary.totalChecked);
  reconciliationLastRunTimestamp.set(Math.floor(Date.parse(report.runAt) / 1000));
}

/**
 * Reconcile a bounded time window of Postgres `payments` against Soroban
 * `vault-registry` purchase receipt anchors and payment receipts.
 *
 * Read-only: never mutates Postgres or on-chain state.
 */
export async function reconcileReceipts(
  options: ReconciliationOptions = {},
): Promise<ReconciliationReport> {
  const deps: ReconciliationDeps = { ...defaultDeps, ...options.deps };
  const nowDate = (deps.now ?? (() => new Date()))();

  const windowHours =
    options.windowHours && options.windowHours > 0 ? options.windowHours : DEFAULT_WINDOW_HOURS;
  const windowEnd = options.windowEnd ?? nowDate;
  const windowStart =
    options.windowStart ?? new Date(windowEnd.getTime() - windowHours * 60 * 60 * 1000);

  const pageSize = clampInt(options.pageSize, DEFAULT_PAGE_SIZE, 1, MAX_PAGE_SIZE);
  const maxPayments = clampInt(options.maxPayments, DEFAULT_MAX_PAYMENTS, 1, MAX_PAYMENTS_CAP);
  const startOffset = clampInt(options.offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const rpcConcurrency = clampInt(
    options.rpcConcurrency,
    DEFAULT_RPC_CONCURRENCY,
    1,
    MAX_RPC_CONCURRENCY,
  );

  // Bounded paginated scan over the time window — never a full-table scan.
  const scannedPayments: PaymentRecord[] = [];
  let currentOffset = startOffset;
  let pagesScanned = 0;
  let hasMore = false;

  while (scannedPayments.length < maxPayments) {
    const remaining = maxPayments - scannedPayments.length;
    const batchLimit = Math.min(pageSize, remaining);
    // Request +1 row to detect whether additional rows exist beyond this page.
    const rows = await deps.fetchPaymentsPage({
      windowStart,
      windowEnd,
      limit: batchLimit + 1,
      offset: currentOffset,
    });
    pagesScanned++;

    if (rows.length > batchLimit) {
      hasMore = true;
      scannedPayments.push(...rows.slice(0, batchLimit));
      currentOffset += batchLimit;
    } else {
      hasMore = false;
      scannedPayments.push(...rows);
      currentOffset += rows.length;
      break;
    }
  }

  let totalRpcCalls = 0;
  const resourceCache = new Map<string, Promise<Pick<Resource, "id" | "creator"> | null>>();

  const getCachedResource = (resourceId: string): Promise<Pick<Resource, "id" | "creator"> | null> => {
    let pending = resourceCache.get(resourceId);
    if (!pending) {
      totalRpcCalls++;
      pending = deps.getResource(resourceId).catch((err) => {
        getLogger().warn(
          { event: "reconciliation_resource_lookup_failed", resourceId, err },
          "failed to fetch on-chain resource during receipt reconciliation",
        );
        return null;
      });
      resourceCache.set(resourceId, pending);
    }
    return pending;
  };

  const discrepancies: ReconciliationDiscrepancy[] = [];
  let inSyncCount = 0;

  // Compare each Postgres payment against on-chain anchor + payment receipt under concurrency cap.
  const perPaymentResults = await runWithConcurrency(
    scannedPayments,
    rpcConcurrency,
    async (payment): Promise<{ discrepancies: ReconciliationDiscrepancy[]; inSync: boolean }> => {
      const issues: ReconciliationDiscrepancy[] = [];

      // 1. Check immutable purchase receipt anchor for (resource_id, buyer)
      totalRpcCalls++;
      const anchor = await deps.getPurchaseReceipt(payment.resourceId, payment.payerAddress);

      // 2. Check on-chain PaymentReceipt by payment.id, falling back to (resource_id, payer) index
      totalRpcCalls++;
      let onChainPayment = await deps.getPayment(payment.id);
      if (!onChainPayment) {
        totalRpcCalls++;
        onChainPayment = await deps.getPaymentByPair(payment.resourceId, payment.payerAddress);
      }

      if (!anchor) {
        issues.push({
          kind: "missing_onchain_anchor",
          paymentId: payment.id,
          receiptId: onChainPayment?.receipt_id,
          resourceId: payment.resourceId,
          payerAddress: payment.payerAddress,
          dbAmount: payment.amount,
          dbRecipient: payment.recipientAddress,
          details: `Postgres payment ${payment.id} has no anchored purchase receipt on-chain for (${payment.resourceId}, ${payment.payerAddress}).`,
        });
      }

      if (onChainPayment) {
        const dbNormalized = safeNormalizeUsdc(payment.amount);
        const chainAmountStroops = BigInt(onChainPayment.amount as unknown as bigint);
        const chainNormalized = stroopsToUsdc(chainAmountStroops);

        if (dbNormalized === null || dbNormalized !== chainNormalized) {
          issues.push({
            kind: "amount_mismatch",
            paymentId: payment.id,
            receiptId: onChainPayment.receipt_id,
            resourceId: payment.resourceId,
            payerAddress: payment.payerAddress,
            dbAmount: payment.amount,
            onChainAmount: chainNormalized,
            details: `Amount mismatch for payment ${payment.id}: DB=${payment.amount} USDC, on-chain=${chainNormalized} USDC.`,
          });
        }
      }

      // 3. Validate payment recipient against on-chain resource owner (cached per resourceId)
      const onChainResource = await getCachedResource(payment.resourceId);
      if (onChainResource && onChainResource.creator !== payment.recipientAddress) {
        issues.push({
          kind: "recipient_mismatch",
          paymentId: payment.id,
          receiptId: onChainPayment?.receipt_id,
          resourceId: payment.resourceId,
          payerAddress: payment.payerAddress,
          dbRecipient: payment.recipientAddress,
          onChainRecipient: onChainResource.creator,
          details: `Recipient mismatch for payment ${payment.id}: DB recipient=${payment.recipientAddress}, on-chain resource creator=${onChainResource.creator}.`,
        });
      }

      return { discrepancies: issues, inSync: issues.length === 0 };
    },
  );

  for (const res of perPaymentResults) {
    if (res.inSync) {
      inSyncCount++;
    } else {
      discrepancies.push(...res.discrepancies);
    }
  }

  // 4. Detect orphan on-chain receipts (on-chain receipts with no matching Postgres payment)
  const onChainCandidates: OnChainReceiptCandidate[] = [
    ...(options.onChainReceipts ?? []),
    ...(deps.fetchOnChainReceiptsInWindow
      ? await deps.fetchOnChainReceiptsInWindow({ windowStart, windowEnd })
      : []),
  ];

  if (onChainCandidates.length > 0) {
    const knownPaymentIds = new Set(scannedPayments.map((p) => p.id));
    const knownPairs = new Set(
      scannedPayments.map((p) => `${p.resourceId}::${p.payerAddress}`),
    );

    // Narrow down candidates not already matched in the scanned page.
    const unmatchedCandidates = onChainCandidates.filter((c) => {
      if (c.receiptId && knownPaymentIds.has(c.receiptId)) return false;
      if (knownPairs.has(`${c.resourceId}::${c.payerAddress}`)) return false;
      return true;
    });

    // Batch-lookup by ID for candidates with receiptId (indexed PK lookup).
    const candidateIds = unmatchedCandidates
      .map((c) => c.receiptId)
      .filter((id): id is string => Boolean(id));
    const dbByIds =
      candidateIds.length > 0 ? await deps.findPaymentsByIds(candidateIds) : [];
    const dbIdSet = new Set(dbByIds.map((p) => p.id));

    for (const candidate of unmatchedCandidates) {
      if (candidate.receiptId && dbIdSet.has(candidate.receiptId)) continue;

      const pairMatch = await deps.findPaymentByResourceAndPayer(
        candidate.resourceId,
        candidate.payerAddress,
      );
      if (pairMatch) continue;

      const onChainAmount =
        candidate.amountStroops !== undefined
          ? stroopsToUsdc(candidate.amountStroops)
          : undefined;

      discrepancies.push({
        kind: "orphan_onchain_receipt",
        receiptId: candidate.receiptId,
        resourceId: candidate.resourceId,
        payerAddress: candidate.payerAddress,
        onChainAmount,
        onChainRecipient: candidate.recipientAddress,
        details: `On-chain receipt${candidate.receiptId ? ` ${candidate.receiptId}` : ""} for (${candidate.resourceId}, ${candidate.payerAddress}) has no matching Postgres payment record.`,
      });
    }
  }

  const byKind: Record<DiscrepancyKind, number> = {
    missing_onchain_anchor: 0,
    amount_mismatch: 0,
    recipient_mismatch: 0,
    orphan_onchain_receipt: 0,
  };
  for (const d of discrepancies) {
    byKind[d.kind]++;
  }

  const report: ReconciliationReport = {
    runAt: nowDate.toISOString(),
    windowStart: windowStart.toISOString(),
    windowEnd: windowEnd.toISOString(),
    pagination: {
      offset: startOffset,
      pageSize,
      maxPayments,
      scanned: scannedPayments.length,
      pagesScanned,
      hasMore,
      nextOffset: hasMore ? currentOffset : null,
    },
    rpcStats: {
      concurrencyCap: rpcConcurrency,
      totalCalls: totalRpcCalls,
    },
    summary: {
      totalChecked: scannedPayments.length,
      inSync: inSyncCount,
      discrepancyCount: discrepancies.length,
      byKind,
    },
    discrepancies,
  };

  updatePrometheusMetrics(report);

  getLogger().info(
    {
      event: "receipt_reconciliation_complete",
      totalChecked: report.summary.totalChecked,
      inSync: report.summary.inSync,
      discrepancyCount: report.summary.discrepancyCount,
      byKind: report.summary.byKind,
      rpcCalls: report.rpcStats.totalCalls,
    },
    "completed on-chain receipt reconciliation",
  );

  return report;
}

// ── Scheduled background audit job ───────────────────────────────────────────

let jobTimer: ReturnType<typeof setInterval> | null = null;
let jobRunning = false;
let lastReport: ReconciliationReport | null = null;

export function getLastReconciliationReport(): ReconciliationReport | null {
  return lastReport;
}

export function __resetReconciliationState(): void {
  lastReport = null;
  jobRunning = false;
}

export function startReceiptReconciliationJob(
  options: {
    intervalMs?: number;
    windowHours?: number;
    rpcConcurrency?: number;
    deps?: Partial<ReconciliationDeps>;
  } = {},
): void {
  const intervalMs = options.intervalMs ?? 900_000;
  if (intervalMs <= 0 || jobTimer) return;

  const runAudit = async () => {
    if (jobRunning) return;
    jobRunning = true;
    try {
      lastReport = await reconcileReceipts({
        windowHours: options.windowHours,
        rpcConcurrency: options.rpcConcurrency,
        deps: options.deps,
      });
    } catch (err) {
      getLogger().error(
        { event: "receipt_reconciliation_job_error", err },
        "scheduled receipt reconciliation audit failed",
      );
    } finally {
      jobRunning = false;
    }
  };

  getLogger().info(
    { event: "receipt_reconciliation_job_start", intervalMs },
    "starting scheduled receipt reconciliation audit job",
  );

  jobTimer = setInterval(() => {
    void runAudit();
  }, intervalMs);
  jobTimer.unref?.();
}

export function stopReceiptReconciliationJob(): void {
  if (jobTimer) {
    clearInterval(jobTimer);
    jobTimer = null;
  }
}
