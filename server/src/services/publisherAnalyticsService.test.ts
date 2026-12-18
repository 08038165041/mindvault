import { describe, it, expect, beforeEach, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { payments, publishers, resources } from "../db/schema.js";

const capturedSelections: Array<{ table: unknown; cols: Record<string, unknown> }> = [];
let mockResourcesResult: any[] = [];
let mockAnalyticsAggResult: any[] = [];
let mockAnalyticsRecentResult: any[] = [];
let mockLeaderboardPubResult: any[] = [];
let mockLeaderboardRevResult: any[] = [];

vi.mock("../config.js", () => ({
  config: { BASE_URL: "http://localhost:4021" },
}));

vi.mock("../db/client.js", () => ({
  db: {
    select: (cols: Record<string, unknown>) => ({
      from: (table: unknown) => {
        capturedSelections.push({ table, cols });
        if (table === resources) {
          return {
            where: () => Promise.resolve(mockResourcesResult),
          };
        }
        if (table === payments) {
          return {
            where: () => ({
              groupBy: () => Promise.resolve(mockAnalyticsAggResult),
              orderBy: () => Promise.resolve(mockAnalyticsRecentResult),
            }),
            innerJoin: () => ({
              innerJoin: () => ({
                groupBy: () => ({
                  orderBy: () => Promise.resolve(mockLeaderboardRevResult),
                }),
              }),
            }),
          };
        }
        if (table === publishers) {
          return {
            leftJoin: () => ({
              groupBy: () => Promise.resolve(mockLeaderboardPubResult),
            }),
          };
        }
        throw new Error("unexpected table in select().from()");
      },
    }),
  },
}));

import {
  aggregateRawPaymentsStroops,
  buildExactPaymentStroopsSql,
  buildPublisherAnalytics,
  buildPublisherLeaderboard,
  getPublisherAnalytics,
  getPublisherLeaderboard,
} from "./publisherAnalyticsService.js";
import { usdcToStroops } from "../utils/usdc.js";

const pgDialect = new PgDialect();

describe("payments schema & exact SQL accounting (#361)", () => {
  it("defines payments.amountStroops as a non-null BIGINT column", () => {
    expect(payments.amountStroops.name).toBe("amount_stroops");
    expect(payments.amountStroops.getSQLType()).toBe("bigint");
    expect(payments.amountStroops.notNull).toBe(true);
  });

  it("compiles exact Postgres NUMERIC/BIGINT SQL with zero floating-point casts", () => {
    const query = pgDialect.sqlToQuery(buildExactPaymentStroopsSql());
    expect(query.sql).toContain('"payments"."amount_stroops"::numeric');
    expect(query.sql).toContain('CAST(TRIM("payments"."amount") AS numeric(38, 7)) * 10000000');
    expect(query.sql.toLowerCase()).not.toContain("float");
    expect(query.sql.toLowerCase()).not.toContain("double");
    expect(query.sql.toLowerCase()).not.toContain("real");
  });
});

describe("aggregateRawPaymentsStroops", () => {
  it("sums 10,000 fractional 0.0000001 USDC payments with zero float drift", () => {
    const rows = Array.from({ length: 10_000 }, () => ({
      amount: "0.0000001",
      amountStroops: 1n,
    }));

    const result = aggregateRawPaymentsStroops(rows);
    expect(result.totalSales).toBe(10_000);
    expect(result.totalEarnedStroops).toBe(10_000n);
    expect(result.totalEarned).toBe("0.0010");
    expect(result.averageSaleStroops).toBe(1n);
    expect(result.averageSaleAmount).toBe("0.0000001");
  });

  it("handles legacy rows without amountStroops via exact decimal parsing", () => {
    const rows = [
      { amount: "0.1" },
      { amount: "0.2" },
      { amount: "0.0000001", amountStroops: null },
    ];

    // IEEE-754 float gives 0.1 + 0.2 = 0.30000000000000004; integer stroops give exact 3000001n
    const result = aggregateRawPaymentsStroops(rows);
    expect(result.totalEarnedStroops).toBe(3_000_001n);
    expect(result.totalEarned).toBe("0.3000001");
    expect(usdcToStroops(result.totalEarned)).toBe(result.totalEarnedStroops);
  });
});

describe("buildPublisherAnalytics", () => {
  it("handles 1-stroop precision and sums exceeding INT64_MAX without overflow or rounding loss", () => {
    const int64Max = 9_223_372_036_854_775_807n;
    const result = buildPublisherAnalytics({
      pubResources: [
        {
          id: "r1",
          title: "One Stroop",
          price: "0.0000001",
          verificationStatus: "verified",
          listed: true,
          createdAt: new Date("2026-01-01"),
        },
        {
          id: "r2",
          title: "Enterprise Archive",
          price: "922337203685.4775807",
          verificationStatus: "verified",
          listed: true,
          createdAt: new Date("2026-01-02"),
        },
      ],
      resourceAggregates: [
        {
          resourceId: "r1",
          totalSales: 1,
          totalEarnedStroops: "1",
          averageSaleStroops: "1",
        },
        {
          resourceId: "r2",
          totalSales: 2,
          // 2 * INT64_MAX returned by Postgres SUM(amount_stroops::numeric)::text
          totalEarnedStroops: (int64Max * 2n).toString(),
          averageSaleStroops: int64Max.toString(),
        },
      ],
      recentPayments: [
        {
          resourceId: "r1",
          payerAddress: "GPAYER1",
          amount: "0.0000001",
          amountStroops: 1n,
          paidAt: new Date("2026-01-03"),
        },
        // Legacy payment row without amountStroops
        {
          resourceId: "r2",
          payerAddress: "GPAYER2",
          amount: "922337203685.4775807",
          paidAt: new Date("2026-01-04"),
        },
      ],
      baseUrl: "http://localhost:4021",
    });

    const expectedTotal = int64Max * 2n + 1n; // 18446744073709551615n
    expect(result.summary.totalSales).toBe(3);
    expect(result.summary.totalEarnedStroops).toBe(expectedTotal.toString());
    expect(result.summary.totalEarned).toBe("1844674407370.9551615");
    expect(usdcToStroops(result.summary.totalEarned)).toBe(expectedTotal);

    expect(result.resources[0]).toMatchObject({
      id: "r1",
      totalEarned: "0.0000001",
      totalEarnedStroops: "1",
      averageSaleAmount: "0.0000001",
      averageSaleStroops: "1",
    });
    expect(result.resources[1].recentPayments[0].amountStroops).toBe(int64Max.toString());
  });
});

describe("buildPublisherLeaderboard", () => {
  it("ranks creators accurately using exact bigint comparison with zero float truncation", () => {
    const leaderboard = buildPublisherLeaderboard(
      [
        {
          id: "p-a",
          name: "Creator A",
          walletAddress: "GA",
          joinedAt: new Date("2026-01-01"),
          totalResources: 1,
          listedResources: 1,
          verifiedResources: 1,
        },
        {
          id: "p-b",
          name: "Creator B",
          walletAddress: "GB",
          joinedAt: new Date("2026-01-02"),
          totalResources: 1,
          listedResources: 1,
          verifiedResources: 1,
        },
        {
          id: "p-c",
          name: "Creator C",
          walletAddress: "GC",
          joinedAt: new Date("2026-01-03"),
          totalResources: 1,
          listedResources: 1,
          verifiedResources: 0,
        },
      ],
      [
        {
          publisherId: "p-a",
          totalSales: 1,
          totalEarnedStroops: "18446744073709551614",
        },
        {
          publisherId: "p-b",
          totalSales: 1,
          totalEarnedStroops: "18446744073709551615",
        },
        {
          publisherId: "p-c",
          totalSales: 1,
          totalEarnedStroops: "1",
        },
      ],
    );

    expect(leaderboard.map((e) => e.id)).toEqual(["p-b", "p-a", "p-c"]);
    expect(leaderboard[0].totalEarned).toBe("1844674407370.9551615");
    expect(leaderboard[0].totalEarnedStroops).toBe("18446744073709551615");
    expect(leaderboard[1].totalEarned).toBe("1844674407370.9551614");
    expect(leaderboard[2].totalEarned).toBe("0.0000001");
    expect(leaderboard[2].totalEarnedStroops).toBe("1");
  });
});

describe("DB aggregation queries (getPublisherAnalytics & getPublisherLeaderboard)", () => {
  beforeEach(() => {
    capturedSelections.length = 0;
    mockResourcesResult = [];
    mockAnalyticsAggResult = [];
    mockAnalyticsRecentResult = [];
    mockLeaderboardPubResult = [];
    mockLeaderboardRevResult = [];
  });

  it("queries Postgres with exact NUMERIC SUM and ROUND(AVG) projections for publisher analytics", async () => {
    mockResourcesResult = [
      {
        id: "r-1",
        title: "Asset",
        price: "0.0000001",
        verificationStatus: "verified",
        listed: true,
        createdAt: new Date("2026-01-01"),
      },
    ];
    mockAnalyticsAggResult = [
      {
        resourceId: "r-1",
        totalSales: 10_000,
        totalEarnedStroops: "10000",
        averageSaleStroops: "1",
      },
    ];
    mockAnalyticsRecentResult = [
      {
        id: "p-1",
        resourceId: "r-1",
        payerAddress: "GPAYER",
        recipientAddress: "GALICE",
        amount: "0.0000001",
        amountStroops: 1n,
        paidAt: new Date("2026-01-02"),
      },
    ];

    const analytics = await getPublisherAnalytics({ id: "pub-1", walletAddress: "GALICE" });

    expect(analytics.summary.totalEarned).toBe("0.0010");
    expect(analytics.summary.totalEarnedStroops).toBe("10000");

    const aggSelect = capturedSelections.find(
      (s) => s.table === payments && "totalEarnedStroops" in s.cols,
    );
    expect(aggSelect).toBeDefined();

    const sumSql = pgDialect.sqlToQuery(aggSelect!.cols.totalEarnedStroops as SQL).sql;
    const avgSql = pgDialect.sqlToQuery(aggSelect!.cols.averageSaleStroops as SQL).sql;
    expect(sumSql).toContain("SUM(");
    expect(sumSql).toContain("::numeric");
    expect(sumSql).toContain("::text");
    expect(avgSql).toContain("ROUND(AVG(");
    expect(avgSql).toContain("::numeric");
  });

  it("queries Postgres with exact NUMERIC SUM/AVG for creator leaderboard", async () => {
    mockLeaderboardPubResult = [
      {
        id: "pub-1",
        name: "Alice",
        walletAddress: "GALICE",
        joinedAt: new Date("2026-01-01"),
        totalResources: 1,
        listedResources: 1,
        verifiedResources: 1,
      },
    ];
    mockLeaderboardRevResult = [
      {
        publisherId: "pub-1",
        totalSales: 10_000,
        totalEarnedStroops: "10000",
        averageSaleStroops: "1",
      },
    ];

    const leaderboard = await getPublisherLeaderboard();

    expect(leaderboard).toHaveLength(1);
    expect(leaderboard[0]).toMatchObject({
      id: "pub-1",
      totalSales: 10_000,
      totalEarned: "0.0010",
      totalEarnedStroops: "10000",
      averageSaleAmount: "0.0000001",
      averageSaleStroops: "1",
    });

    const revSelect = capturedSelections.find(
      (s) => s.table === payments && "totalEarnedStroops" in s.cols,
    );
    expect(revSelect).toBeDefined();
    const sumSql = pgDialect.sqlToQuery(revSelect!.cols.totalEarnedStroops as SQL).sql;
    expect(sumSql).toContain('"payments"."amount_stroops"::numeric');
  });
});
