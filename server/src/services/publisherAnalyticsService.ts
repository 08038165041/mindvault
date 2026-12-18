import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { payments, publishers, resources } from "../db/schema.js";
import { config } from "../config.js";
import {
  averageStroops,
  formatStroopsUsdc,
  parseStroops,
  resolvePaymentStroops,
  sumStroops,
} from "../utils/usdc.js";

/**
 * Exact PostgreSQL NUMERIC expression for a payment's 7-decimal USDC stroop value.
 * Uses the stored `amount_stroops` BIGINT column (cast to NUMERIC to avoid 64-bit
 * overflow during SUM/AVG across large payment volumes) and falls back to exact
 * NUMERIC decimal parsing of `amount` for any legacy rows predating backfill.
 */
export function buildExactPaymentStroopsSql() {
  return sql`COALESCE(
    ${payments.amountStroops}::numeric,
    ROUND(CAST(TRIM(${payments.amount}) AS numeric(38, 7)) * 10000000)
  )`;
}

export interface PublisherResourceRow {
  id: string;
  title: string;
  price: string;
  verificationStatus: "pending" | "verified" | "rejected" | "skipped";
  listed: boolean;
  createdAt: Date;
}

export interface ResourcePaymentAggregateRow {
  resourceId: string;
  totalSales: number | string;
  totalEarnedStroops: bigint | number | string | null;
  averageSaleStroops?: bigint | number | string | null;
}

export interface RecentPaymentRow {
  id?: string;
  resourceId: string;
  payerAddress: string;
  recipientAddress?: string;
  amount: string;
  amountStroops?: bigint | number | string | null;
  paidAt: Date;
}

export interface PublisherAnalyticsResult {
  summary: {
    totalEarned: string;
    totalEarnedStroops: string;
    averageSaleAmount: string;
    averageSaleStroops: string;
    currency: "USDC";
    totalSales: number;
    totalResources: number;
    listedResources: number;
    verification: {
      verified: number;
      rejected: number;
      pending: number;
    };
  };
  resources: Array<{
    id: string;
    title: string;
    price: string;
    accessUrl: string;
    verificationStatus: "pending" | "verified" | "rejected" | "skipped";
    listed: boolean;
    createdAt: Date;
    totalSales: number;
    totalEarned: string;
    totalEarnedStroops: string;
    averageSaleAmount: string;
    averageSaleStroops: string;
    recentPayments: Array<{
      payerAddress: string;
      amount: string;
      amountStroops: string;
      paidAt: Date;
    }>;
  }>;
}

export interface LeaderboardPublisherRow {
  id: string;
  name: string;
  walletAddress: string;
  joinedAt: Date;
  totalResources: number | string;
  listedResources: number | string;
  verifiedResources: number | string;
}

export interface LeaderboardRevenueRow {
  publisherId: string;
  totalSales: number | string;
  totalEarnedStroops: bigint | number | string | null;
  averageSaleStroops?: bigint | number | string | null;
}

export interface LeaderboardEntry {
  id: string;
  name: string;
  walletAddress: string;
  joinedAt: Date;
  totalResources: number;
  listedResources: number;
  verifiedResources: number;
  totalSales: number;
  totalEarned: string;
  totalEarnedStroops: string;
  averageSaleAmount: string;
  averageSaleStroops: string;
}

/**
 * Pure exact-stroop aggregation over raw payment rows (supports both `amountStroops`
 * and legacy rows with only decimal `amount`). Never uses IEEE-754 floating point.
 */
export function aggregateRawPaymentsStroops(
  paymentRows: ReadonlyArray<{
    amount: string;
    amountStroops?: bigint | number | string | null;
  }>,
): {
  totalSales: number;
  totalEarnedStroops: bigint;
  averageSaleStroops: bigint;
  totalEarned: string;
  averageSaleAmount: string;
} {
  const stroopsList = paymentRows.map((p) => resolvePaymentStroops(p));
  const totalSales = stroopsList.length;
  const totalEarnedStroops = sumStroops(stroopsList);
  const averageSaleStroops = averageStroops(totalEarnedStroops, totalSales);

  return {
    totalSales,
    totalEarnedStroops,
    averageSaleStroops,
    totalEarned: formatStroopsUsdc(totalEarnedStroops),
    averageSaleAmount: formatStroopsUsdc(averageSaleStroops),
  };
}

/**
 * Combines publisher resources, exact per-resource SQL aggregates, and recent payments
 * into the serialized `/publishers/me/analytics` payload. All monetary sums and averages
 * stay in exact `bigint` stroops until the serialization boundary.
 */
export function buildPublisherAnalytics(params: {
  pubResources: PublisherResourceRow[];
  resourceAggregates: ResourcePaymentAggregateRow[];
  recentPayments: RecentPaymentRow[];
  baseUrl: string;
}): PublisherAnalyticsResult {
  const aggByResource = new Map<
    string,
    { totalSales: number; totalEarnedStroops: bigint; averageSaleStroops: bigint }
  >();

  for (const row of params.resourceAggregates) {
    const totalSales = Number(row.totalSales);
    const totalEarnedStroops = parseStroops(row.totalEarnedStroops);
    const averageSaleStroops =
      row.averageSaleStroops !== undefined && row.averageSaleStroops !== null
        ? parseStroops(row.averageSaleStroops)
        : averageStroops(totalEarnedStroops, totalSales);

    aggByResource.set(row.resourceId, {
      totalSales,
      totalEarnedStroops,
      averageSaleStroops,
    });
  }

  const recentByResource = new Map<string, RecentPaymentRow[]>();
  for (const payment of params.recentPayments) {
    const bucket = recentByResource.get(payment.resourceId);
    if (!bucket) {
      recentByResource.set(payment.resourceId, [payment]);
    } else if (bucket.length < 5) {
      bucket.push(payment);
    }
  }

  let summaryTotalEarnedStroops = 0n;
  let summaryTotalSales = 0;

  const resourceStats = params.pubResources.map((r) => {
    const agg = aggByResource.get(r.id);
    const totalSales = agg?.totalSales ?? 0;
    const totalEarnedStroops = agg?.totalEarnedStroops ?? 0n;
    const averageSaleStroops = agg?.averageSaleStroops ?? 0n;

    summaryTotalEarnedStroops += totalEarnedStroops;
    summaryTotalSales += totalSales;

    const recent = (recentByResource.get(r.id) ?? []).slice(0, 5).map((p) => {
      const paymentStroops = resolvePaymentStroops(p);
      return {
        payerAddress: p.payerAddress,
        amount: p.amount,
        amountStroops: paymentStroops.toString(),
        paidAt: p.paidAt,
      };
    });

    return {
      id: r.id,
      title: r.title,
      price: r.price,
      accessUrl: `${params.baseUrl}/resources/${r.id}`,
      verificationStatus: r.verificationStatus,
      listed: r.listed,
      createdAt: r.createdAt,
      totalSales,
      totalEarned: formatStroopsUsdc(totalEarnedStroops),
      totalEarnedStroops: totalEarnedStroops.toString(),
      averageSaleAmount: formatStroopsUsdc(averageSaleStroops),
      averageSaleStroops: averageSaleStroops.toString(),
      recentPayments: recent,
    };
  });

  const summaryAverageSaleStroops = averageStroops(summaryTotalEarnedStroops, summaryTotalSales);

  const totalResources = params.pubResources.length;
  const listedResources = params.pubResources.filter((r) => r.listed).length;
  const verifiedResources = params.pubResources.filter(
    (r) => r.verificationStatus === "verified",
  ).length;
  const rejectedResources = params.pubResources.filter(
    (r) => r.verificationStatus === "rejected",
  ).length;
  const pendingResources = params.pubResources.filter(
    (r) => r.verificationStatus === "pending",
  ).length;

  return {
    summary: {
      totalEarned: formatStroopsUsdc(summaryTotalEarnedStroops),
      totalEarnedStroops: summaryTotalEarnedStroops.toString(),
      averageSaleAmount: formatStroopsUsdc(summaryAverageSaleStroops),
      averageSaleStroops: summaryAverageSaleStroops.toString(),
      currency: "USDC",
      totalSales: summaryTotalSales,
      totalResources,
      listedResources,
      verification: {
        verified: verifiedResources,
        rejected: rejectedResources,
        pending: pendingResources,
      },
    },
    resources: resourceStats,
  };
}

/**
 * Merges publisher counts with exact Postgres revenue aggregates, ranks by exact
 * `bigint` stroops descending (zero float drift), and formats USDC totals at the
 * serialization boundary.
 */
export function buildPublisherLeaderboard(
  publisherRows: LeaderboardPublisherRow[],
  revenueRows: LeaderboardRevenueRow[],
): LeaderboardEntry[] {
  const revenueByPublisher = new Map<
    string,
    { totalSales: number; totalEarnedStroops: bigint; averageSaleStroops: bigint }
  >();

  for (const row of revenueRows) {
    const totalSales = Number(row.totalSales);
    const totalEarnedStroops = parseStroops(row.totalEarnedStroops);
    const averageSaleStroops =
      row.averageSaleStroops !== undefined && row.averageSaleStroops !== null
        ? parseStroops(row.averageSaleStroops)
        : averageStroops(totalEarnedStroops, totalSales);

    revenueByPublisher.set(row.publisherId, {
      totalSales,
      totalEarnedStroops,
      averageSaleStroops,
    });
  }

  const ranked = publisherRows.map((pub) => {
    const rev = revenueByPublisher.get(pub.id);
    const totalSales = rev?.totalSales ?? 0;
    const totalEarnedStroops = rev?.totalEarnedStroops ?? 0n;
    const averageSaleStroops = rev?.averageSaleStroops ?? 0n;

    return {
      pub,
      totalSales,
      totalEarnedStroops,
      averageSaleStroops,
    };
  });

  // Sort strictly by exact bigint stroops descending (with totalSales tie-breaker).
  ranked.sort((a, b) => {
    if (b.totalEarnedStroops !== a.totalEarnedStroops) {
      return b.totalEarnedStroops > a.totalEarnedStroops ? 1 : -1;
    }
    return b.totalSales - a.totalSales;
  });

  return ranked.map(({ pub, totalSales, totalEarnedStroops, averageSaleStroops }) => ({
    id: pub.id,
    name: pub.name,
    walletAddress: pub.walletAddress,
    joinedAt: pub.joinedAt,
    totalResources: Number(pub.totalResources),
    listedResources: Number(pub.listedResources),
    verifiedResources: Number(pub.verifiedResources),
    totalSales,
    totalEarned: formatStroopsUsdc(totalEarnedStroops),
    totalEarnedStroops: totalEarnedStroops.toString(),
    averageSaleAmount: formatStroopsUsdc(averageSaleStroops),
    averageSaleStroops: averageSaleStroops.toString(),
  }));
}

/**
 * Computes authenticated publisher analytics using exact PostgreSQL NUMERIC/BIGINT
 * stroop aggregations.
 */
export async function getPublisherAnalytics(publisher: {
  id: string;
  walletAddress: string;
}): Promise<PublisherAnalyticsResult> {
  const pubResources = await db
    .select({
      id: resources.id,
      title: resources.title,
      price: resources.price,
      verificationStatus: resources.verificationStatus,
      listed: resources.listed,
      createdAt: resources.createdAt,
    })
    .from(resources)
    .where(eq(resources.publisherId, publisher.id));

  const resourceIds = pubResources.map((r) => r.id);

  let resourceAggregates: ResourcePaymentAggregateRow[] = [];
  let recentPayments: RecentPaymentRow[] = [];

  if (resourceIds.length > 0) {
    const exactStroopsSql = buildExactPaymentStroopsSql();
    const paymentFilter = and(
      inArray(payments.resourceId, resourceIds),
      eq(payments.recipientAddress, publisher.walletAddress),
    );

    [resourceAggregates, recentPayments] = await Promise.all([
      db
        .select({
          resourceId: payments.resourceId,
          totalSales: sql<number>`COUNT(${payments.id})::integer`,
          totalEarnedStroops: sql<string>`COALESCE(SUM(${exactStroopsSql}), 0)::numeric(38, 0)::text`,
          averageSaleStroops: sql<string>`COALESCE(ROUND(AVG(${exactStroopsSql})), 0)::numeric(38, 0)::text`,
        })
        .from(payments)
        .where(paymentFilter)
        .groupBy(payments.resourceId),
      db
        .select({
          id: payments.id,
          resourceId: payments.resourceId,
          payerAddress: payments.payerAddress,
          recipientAddress: payments.recipientAddress,
          amount: payments.amount,
          amountStroops: payments.amountStroops,
          paidAt: payments.paidAt,
        })
        .from(payments)
        .where(paymentFilter)
        .orderBy(desc(payments.paidAt)),
    ]);
  }

  return buildPublisherAnalytics({
    pubResources,
    resourceAggregates,
    recentPayments,
    baseUrl: config.BASE_URL,
  });
}

/**
 * Computes the public creator leaderboard using exact PostgreSQL NUMERIC/BIGINT
 * stroop aggregations and ranking.
 */
export async function getPublisherLeaderboard(): Promise<LeaderboardEntry[]> {
  const exactStroopsSql = buildExactPaymentStroopsSql();

  const [publisherRows, revenueRows] = await Promise.all([
    db
      .select({
        id: publishers.id,
        name: publishers.name,
        walletAddress: publishers.walletAddress,
        joinedAt: publishers.createdAt,
        totalResources: sql<number>`COUNT(${resources.id})::integer`,
        listedResources: sql<number>`COUNT(${resources.id}) FILTER (WHERE ${resources.listed} = true)::integer`,
        verifiedResources: sql<number>`COUNT(${resources.id}) FILTER (WHERE ${resources.verificationStatus} = 'verified')::integer`,
      })
      .from(publishers)
      .leftJoin(resources, eq(resources.publisherId, publishers.id))
      .groupBy(publishers.id, publishers.name, publishers.walletAddress, publishers.createdAt),
    db
      .select({
        publisherId: publishers.id,
        totalSales: sql<number>`COUNT(${payments.id})::integer`,
        totalEarnedStroops: sql<string>`COALESCE(SUM(${exactStroopsSql}), 0)::numeric(38, 0)::text`,
        averageSaleStroops: sql<string>`COALESCE(ROUND(AVG(${exactStroopsSql})), 0)::numeric(38, 0)::text`,
      })
      .from(payments)
      .innerJoin(resources, eq(payments.resourceId, resources.id))
      .innerJoin(
        publishers,
        and(
          eq(resources.publisherId, publishers.id),
          eq(payments.recipientAddress, publishers.walletAddress),
        ),
      )
      .groupBy(publishers.id)
      .orderBy(sql`COALESCE(SUM(${exactStroopsSql}), 0) DESC`),
  ]);

  return buildPublisherLeaderboard(publisherRows, revenueRows);
}
