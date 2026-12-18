import React, { useMemo, useState } from "react";
import { useAnalytics } from "../hooks/useAnalytics.js";
import {
  ANALYTICS_TIME_RANGES,
  type AnalyticsData,
  type AnalyticsTimePoint,
  type AnalyticsTimeRange,
  type RecentPayment,
  type ResourceStat,
} from "../api/analytics.js";
import { buildCsv, downloadTextFile } from "../lib/csvExport.js";

interface Props {
  apiKey: string;
}

const RANGE_LABELS: Record<AnalyticsTimeRange, string> = {
  "7d": "7D",
  "30d": "30D",
  "90d": "90D",
  all: "All",
};

const RANGE_DESCRIPTIONS: Record<AnalyticsTimeRange, string> = {
  "7d": "Last 7 days",
  "30d": "Last 30 days",
  "90d": "Last 90 days",
  all: "All time",
};

/**
 * Returns chronological revenue & sales volume buckets. Uses server-supplied
 * `timeSeries` when available, otherwise aggregates from resource payments.
 */
export function deriveAnalyticsTimeSeries(data: AnalyticsData): AnalyticsTimePoint[] {
  if (data.timeSeries && data.timeSeries.length > 0) {
    return [...data.timeSeries].sort((a, b) => a.date.localeCompare(b.date));
  }

  const buckets = new Map<string, { revenue: number; sales: number }>();
  for (const resource of data.resources) {
    for (const payment of resource.recentPayments) {
      const parsed = new Date(payment.paidAt);
      if (Number.isNaN(parsed.getTime())) continue;
      const dateKey = parsed.toISOString().slice(0, 10);
      const current = buckets.get(dateKey) ?? { revenue: 0, sales: 0 };
      const amount = Number.parseFloat(payment.amount);
      current.revenue += Number.isFinite(amount) ? amount : 0;
      current.sales += 1;
      buckets.set(dateKey, current);
    }
  }

  return Array.from(buckets.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, vals]) => ({
      date,
      revenue: Number(vals.revenue.toFixed(4)),
      sales: vals.sales,
    }));
}

/**
 * Builds a formula-safe CSV financial report of creator analytics.
 */
export function buildAnalyticsCsv(data: AnalyticsData, range: AnalyticsTimeRange): string {
  const totalEarnedNum = Number.parseFloat(data.summary.totalEarned) || 0;
  return buildCsv(
    [
      "Time Range",
      "Resource ID",
      "Title",
      "Price (USDC)",
      "Status",
      "Listed",
      "Sales",
      "Total Earned (USDC)",
      "Revenue Share (%)",
      "Conversion Rate (%)",
    ],
    data.resources.map((r) => {
      const earnedNum = Number.parseFloat(r.totalEarned) || 0;
      const share = totalEarnedNum > 0 ? ((earnedNum / totalEarnedNum) * 100).toFixed(1) : "0.0";
      const conversion =
        r.conversionRate !== undefined
          ? r.conversionRate.toFixed(1)
          : r.views && r.views > 0
            ? ((r.totalSales / r.views) * 100).toFixed(1)
            : "";
      return [
        range,
        r.id,
        r.title,
        r.price,
        r.verificationStatus,
        r.listed ? "yes" : "no",
        r.totalSales,
        r.totalEarned,
        share,
        conversion,
      ];
    }),
  );
}

export function AnalyticsDashboard({ apiKey }: Props) {
  const { data, range, setRange, loading, error, reload } = useAnalytics(apiKey);
  const [chartView, setChartView] = useState<"charts" | "table">("charts");

  const timeSeries = useMemo(() => (data ? deriveAnalyticsTimeSeries(data) : []), [data]);

  const handleExportCsv = () => {
    if (!data) return;
    const csv = buildAnalyticsCsv(data, range);
    downloadTextFile(csv, `mindvault-analytics-${range}.csv`, "text/csv;charset=utf-8");
  };

  // Initial loading state (no cached data yet)
  if (loading && !data) {
    return (
      <div
        data-testid="analytics-loading-skeleton"
        className="mt-8 space-y-4"
        aria-live="polite"
        aria-busy="true"
      >
        <p className="text-center text-sm text-gray-500">Loading analytics…</p>
        <div className="grid gap-4 sm:grid-cols-4">
          {[0, 1, 2, 3].map((i) => (
            <div
              key={i}
              className="h-24 animate-pulse rounded-xl border border-gray-200 bg-gray-100 dark:border-gray-700 dark:bg-gray-800"
            />
          ))}
        </div>
        <div className="h-56 animate-pulse rounded-xl border border-gray-200 bg-gray-100 dark:border-gray-700 dark:bg-gray-800" />
      </div>
    );
  }

  // Full error state (no prior data available)
  if (error && !data) {
    return (
      <div
        role="alert"
        className="mt-8 flex flex-col items-center gap-3 rounded-xl border border-red-200 bg-red-50 p-6 text-center text-sm text-red-700 dark:border-red-800 dark:bg-red-950/50 dark:text-red-300"
      >
        <p>Error: {error}</p>
        <button
          type="button"
          onClick={reload}
          className="rounded-lg bg-red-600 px-4 py-2 text-xs font-medium text-white hover:bg-red-700"
        >
          Retry
        </button>
      </div>
    );
  }

  if (!data) return null;

  const { summary, resources } = data;
  const totalEarnedNum = Number.parseFloat(summary.totalEarned) || 0;
  const avgOrderValue =
    summary.totalSales > 0 ? (totalEarnedNum / summary.totalSales).toFixed(2) : "0.00";

  return (
    <div className="mt-8 space-y-6" aria-live="polite">
      {/* ── Toolbar: Time Range Selector & Export ──────────────────────── */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label="Analytics time range"
            className="inline-flex rounded-lg border border-gray-200 bg-gray-50 p-1 dark:border-gray-700 dark:bg-gray-900"
          >
            {ANALYTICS_TIME_RANGES.map((option) => {
              const active = range === option;
              return (
                <button
                  key={option}
                  type="button"
                  aria-pressed={active}
                  title={RANGE_DESCRIPTIONS[option]}
                  onClick={() => setRange(option)}
                  className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                    active
                      ? "bg-indigo-600 text-white shadow-sm"
                      : "text-gray-600 hover:text-gray-900 dark:text-gray-300 dark:hover:text-white"
                  }`}
                >
                  {RANGE_LABELS[option]}
                </button>
              );
            })}
          </div>
          {loading && (
            <span
              role="status"
              aria-busy="true"
              className="text-xs text-gray-500 dark:text-gray-400"
            >
              Updating…
            </span>
          )}
        </div>

        <button
          type="button"
          onClick={handleExportCsv}
          disabled={resources.length === 0}
          className="self-start rounded-lg border border-gray-300 px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 sm:self-auto dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-700"
        >
          Export CSV
        </button>
      </div>

      {/* ── Partial-Error Banner (when refresh fails but prior data exists) ── */}
      {error && (
        <div
          role="alert"
          data-testid="analytics-partial-error"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-xs text-amber-900 dark:border-amber-700 dark:bg-amber-950/60 dark:text-amber-200"
        >
          <span>
            Unable to refresh {RANGE_DESCRIPTIONS[range].toLowerCase()} analytics ({error}). Showing
            last loaded metrics.
          </span>
          <button
            type="button"
            onClick={reload}
            className="rounded-md bg-amber-600 px-3 py-1 font-medium text-white hover:bg-amber-700"
          >
            Retry
          </button>
        </div>
      )}

      {/* ── Empty State: No Resources Published ────────────────────────── */}
      {summary.totalResources === 0 ? (
        <div
          className="rounded-xl border border-dashed border-gray-200 p-10 text-center text-gray-500 dark:border-gray-700 dark:text-gray-400"
          aria-live="polite"
        >
          <p className="text-lg font-medium">No resources yet</p>
          <p className="mt-1 text-sm">
            Publish your first resource to start earning USDC directly to your Stellar wallet.
          </p>
        </div>
      ) : (
        <>
          {/* ── KPI Summary Cards ────────────────────────────────────────── */}
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <StatCard
              label="Total earned"
              value={`${summary.totalEarned} ${summary.currency}`}
              note={`${RANGE_DESCRIPTIONS[range]} · Paid directly to your wallet`}
            />
            <StatCard
              label="Total sales"
              value={String(summary.totalSales)}
              note={`across ${summary.totalResources} resource${summary.totalResources !== 1 ? "s" : ""}`}
            />
            <StatCard
              label="Avg order value"
              value={`${avgOrderValue} ${summary.currency}`}
              note={summary.totalSales > 0 ? "Per completed x402 sale" : "No completed sales yet"}
            />
            <StatCard
              label="Listed resources"
              value={`${summary.listedResources} / ${summary.totalResources}`}
              note={`${summary.verification.verified} verified · ${summary.verification.pending} pending`}
            />
          </div>

          {/* ── Revenue & Sales Volume Charts + Accessible Table Fallback ── */}
          <section
            aria-label="Revenue and sales trends"
            className="rounded-xl border border-gray-200 bg-white p-5 shadow-sm dark:border-gray-700 dark:bg-gray-800"
          >
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
                  Revenue &amp; Sales Volume ({RANGE_DESCRIPTIONS[range]})
                </h3>
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  Daily USDC earnings and completed x402 purchases
                </p>
              </div>
              {summary.totalSales > 0 && timeSeries.length > 0 && (
                <div
                  role="group"
                  aria-label="Chart display mode"
                  className="inline-flex rounded-lg border border-gray-200 bg-gray-50 p-0.5 text-xs dark:border-gray-700 dark:bg-gray-900"
                >
                  <button
                    type="button"
                    aria-pressed={chartView === "charts"}
                    onClick={() => setChartView("charts")}
                    className={`rounded-md px-2.5 py-1 font-medium ${
                      chartView === "charts"
                        ? "bg-white text-gray-900 shadow-sm dark:bg-gray-700 dark:text-white"
                        : "text-gray-600 dark:text-gray-400"
                    }`}
                  >
                    Charts
                  </button>
                  <button
                    type="button"
                    aria-pressed={chartView === "table"}
                    onClick={() => setChartView("table")}
                    className={`rounded-md px-2.5 py-1 font-medium ${
                      chartView === "table"
                        ? "bg-white text-gray-900 shadow-sm dark:bg-gray-700 dark:text-white"
                        : "text-gray-600 dark:text-gray-400"
                    }`}
                  >
                    Data table
                  </button>
                </div>
              )}
            </div>

            {summary.totalSales === 0 || timeSeries.length === 0 ? (
              <div
                data-testid="analytics-zero-sales"
                className="rounded-lg border border-dashed border-gray-200 p-8 text-center dark:border-gray-700"
              >
                <p className="text-sm font-medium text-gray-700 dark:text-gray-300">
                  No sales recorded in {RANGE_DESCRIPTIONS[range].toLowerCase()}.
                </p>
                <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                  Share your resource access URLs or switch to a wider time range to see historical
                  trends.
                </p>
                {range !== "all" && (
                  <button
                    type="button"
                    onClick={() => setRange("all")}
                    className="mt-3 rounded-lg border border-indigo-600 px-3 py-1.5 text-xs font-medium text-indigo-600 hover:bg-indigo-50 dark:border-indigo-400 dark:text-indigo-400 dark:hover:bg-indigo-950/40"
                  >
                    View all time
                  </button>
                )}
              </div>
            ) : chartView === "charts" ? (
              <div className="grid gap-6 lg:grid-cols-2">
                <RevenueTrendChart points={timeSeries} currency={summary.currency} />
                <SalesVolumeChart points={timeSeries} />
              </div>
            ) : (
              <AccessibleSeriesTable points={timeSeries} currency={summary.currency} />
            )}
          </section>

          {/* ── Per-Resource Breakdown & Conversion Share ───────────────── */}
          <section aria-label="Per-resource breakdown" className="space-y-3">
            <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
              Per-resource breakdown
            </h3>
            <div className="space-y-3">
              {resources.map((r) => (
                <ResourceRow
                  key={r.id}
                  resource={r}
                  totalEarned={totalEarnedNum}
                  totalSales={summary.totalSales}
                  currency={summary.currency}
                />
              ))}
            </div>
          </section>
        </>
      )}
    </div>
  );
}

function RevenueTrendChart({
  points,
  currency,
}: {
  points: AnalyticsTimePoint[];
  currency: string;
}) {
  const width = 420;
  const height = 180;
  const padX = 36;
  const padY = 20;
  const maxRev = Math.max(...points.map((p) => p.revenue), 1);
  const innerW = width - padX * 2;
  const innerH = height - padY * 2;

  const coords = points.map((p, idx) => {
    const x =
      points.length === 1 ? padX + innerW / 2 : padX + (idx / (points.length - 1)) * innerW;
    const y = padY + innerH - (p.revenue / maxRev) * innerH;
    return { ...p, x, y };
  });

  const linePath = coords.map((c, i) => `${i === 0 ? "M" : "L"} ${c.x.toFixed(1)} ${c.y.toFixed(1)}`).join(" ");
  const areaPath =
    coords.length > 0
      ? `${linePath} L ${coords[coords.length - 1].x.toFixed(1)} ${(padY + innerH).toFixed(1)} L ${coords[0].x.toFixed(1)} ${(padY + innerH).toFixed(1)} Z`
      : "";

  return (
    <div className="rounded-lg border border-gray-100 bg-gray-50/50 p-3 dark:border-gray-700 dark:bg-gray-900/40">
      <p className="mb-2 text-xs font-medium text-gray-600 dark:text-gray-300">
        Revenue ({currency})
      </p>
      <svg
        role="img"
        aria-labelledby="revenue-chart-title revenue-chart-desc"
        viewBox={`0 0 ${width} ${height}`}
        className="h-44 w-full overflow-visible"
      >
        <title id="revenue-chart-title">Revenue trend chart</title>
        <desc id="revenue-chart-desc">
          Line chart of daily revenue in {currency} across {points.length} data points.
        </desc>
        <line
          x1={padX}
          y1={padY + innerH}
          x2={width - padX}
          y2={padY + innerH}
          className="stroke-gray-200 dark:stroke-gray-700"
          strokeWidth="1"
        />
        {coords.length > 1 && (
          <path d={areaPath} className="fill-indigo-500/15 dark:fill-indigo-400/20" />
        )}
        {coords.length > 1 && (
          <path
            d={linePath}
            fill="none"
            className="stroke-indigo-600 dark:stroke-indigo-400"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
        {coords.map((c) => (
          <circle
            key={c.date}
            cx={c.x}
            cy={c.y}
            r={4}
            tabIndex={0}
            aria-label={`${c.date}: ${c.revenue.toFixed(2)} ${currency}`}
            className="fill-indigo-600 stroke-white focus:outline-none focus:ring-2 dark:fill-indigo-400 dark:stroke-gray-800"
            strokeWidth="1.5"
          >
            <title>
              {c.date}: {c.revenue.toFixed(2)} {currency}
            </title>
          </circle>
        ))}
        <text x={padX} y={height - 2} className="fill-gray-400 text-[10px]">
          {points[0]?.date}
        </text>
        {points.length > 1 && (
          <text
            x={width - padX}
            y={height - 2}
            textAnchor="end"
            className="fill-gray-400 text-[10px]"
          >
            {points[points.length - 1]?.date}
          </text>
        )}
      </svg>
    </div>
  );
}

function SalesVolumeChart({ points }: { points: AnalyticsTimePoint[] }) {
  const width = 420;
  const height = 180;
  const padX = 36;
  const padY = 20;
  const maxSales = Math.max(...points.map((p) => p.sales), 1);
  const innerW = width - padX * 2;
  const innerH = height - padY * 2;
  const slotW = innerW / Math.max(points.length, 1);
  const barW = Math.max(8, Math.min(36, slotW * 0.65));

  return (
    <div className="rounded-lg border border-gray-100 bg-gray-50/50 p-3 dark:border-gray-700 dark:bg-gray-900/40">
      <p className="mb-2 text-xs font-medium text-gray-600 dark:text-gray-300">Sales volume</p>
      <svg
        role="img"
        aria-labelledby="sales-chart-title sales-chart-desc"
        viewBox={`0 0 ${width} ${height}`}
        className="h-44 w-full overflow-visible"
      >
        <title id="sales-chart-title">Sales volume chart</title>
        <desc id="sales-chart-desc">
          Bar chart of daily completed sales across {points.length} data points.
        </desc>
        <line
          x1={padX}
          y1={padY + innerH}
          x2={width - padX}
          y2={padY + innerH}
          className="stroke-gray-200 dark:stroke-gray-700"
          strokeWidth="1"
        />
        {points.map((p, idx) => {
          const barH = (p.sales / maxSales) * innerH;
          const x = padX + idx * slotW + (slotW - barW) / 2;
          const y = padY + innerH - barH;
          return (
            <rect
              key={p.date}
              x={x}
              y={y}
              width={barW}
              height={Math.max(2, barH)}
              rx={3}
              tabIndex={0}
              aria-label={`${p.date}: ${p.sales} sale${p.sales !== 1 ? "s" : ""}`}
              className="fill-emerald-500 hover:fill-emerald-600 focus:outline-none dark:fill-emerald-400"
            >
              <title>
                {p.date}: {p.sales} sale{p.sales !== 1 ? "s" : ""}
              </title>
            </rect>
          );
        })}
        <text x={padX} y={height - 2} className="fill-gray-400 text-[10px]">
          {points[0]?.date}
        </text>
        {points.length > 1 && (
          <text
            x={width - padX}
            y={height - 2}
            textAnchor="end"
            className="fill-gray-400 text-[10px]"
          >
            {points[points.length - 1]?.date}
          </text>
        )}
      </svg>
    </div>
  );
}

function AccessibleSeriesTable({
  points,
  currency,
}: {
  points: AnalyticsTimePoint[];
  currency: string;
}) {
  const handleRowKeyDown = (e: React.KeyboardEvent<HTMLTableRowElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      (e.currentTarget.nextElementSibling as HTMLElement | null)?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      (e.currentTarget.previousElementSibling as HTMLElement | null)?.focus();
    }
  };

  return (
    <div className="overflow-x-auto rounded-lg border border-gray-200 dark:border-gray-700">
      <table
        aria-label="Revenue and sales volume data table"
        className="min-w-full divide-y divide-gray-200 text-sm dark:divide-gray-700"
      >
        <thead className="bg-gray-50 dark:bg-gray-900/50">
          <tr>
            <th
              scope="col"
              className="px-4 py-2.5 text-left text-xs font-medium uppercase tracking-wider text-gray-500 dark:text-gray-400"
            >
              Date
            </th>
            <th
              scope="col"
              className="px-4 py-2.5 text-right text-xs font-medium uppercase tracking-wider text-gray-500 dark:text-gray-400"
            >
              Revenue ({currency})
            </th>
            <th
              scope="col"
              className="px-4 py-2.5 text-right text-xs font-medium uppercase tracking-wider text-gray-500 dark:text-gray-400"
            >
              Sales
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-200 bg-white dark:divide-gray-700 dark:bg-gray-800">
          {points.map((point) => (
            <tr
              key={point.date}
              tabIndex={0}
              onKeyDown={handleRowKeyDown}
              className="focus:bg-indigo-50 focus:outline-none dark:focus:bg-indigo-950/40"
            >
              <td className="whitespace-nowrap px-4 py-2.5 font-mono text-xs text-gray-900 dark:text-gray-100">
                {point.date}
              </td>
              <td className="whitespace-nowrap px-4 py-2.5 text-right font-medium text-indigo-600 dark:text-indigo-400">
                {point.revenue.toFixed(4)}
              </td>
              <td className="whitespace-nowrap px-4 py-2.5 text-right text-gray-700 dark:text-gray-300">
                {point.sales}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function StatCard({ label, value, note }: { label: string; value: string; note: string }) {
  return (
    <div className="rounded-xl border border-gray-200 bg-white p-5 shadow-sm dark:border-gray-700 dark:bg-gray-800">
      <p className="text-xs font-medium uppercase tracking-wide text-gray-500 dark:text-gray-400">
        {label}
      </p>
      <p className="mt-1 text-2xl font-bold text-gray-900 dark:text-gray-100">{value}</p>
      <p className="mt-1 text-xs text-gray-400 dark:text-gray-500">{note}</p>
    </div>
  );
}

function ResourceRow({
  resource: r,
  totalEarned,
  totalSales,
  currency,
}: {
  resource: ResourceStat;
  totalEarned: number;
  totalSales: number;
  currency: string;
}) {
  const [open, setOpen] = useState(false);
  const earnedNum = Number.parseFloat(r.totalEarned) || 0;
  const revenueSharePct = totalEarned > 0 ? (earnedNum / totalEarned) * 100 : 0;
  const salesSharePct = totalSales > 0 ? (r.totalSales / totalSales) * 100 : 0;
  const conversionPct =
    r.conversionRate !== undefined
      ? r.conversionRate
      : r.views && r.views > 0
        ? (r.totalSales / r.views) * 100
        : null;

  return (
    <div className="rounded-xl border border-gray-200 bg-white shadow-sm dark:border-gray-700 dark:bg-gray-800">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between gap-4 px-5 py-4 text-left"
      >
        <div className="min-w-0 flex-1">
          <p className="truncate font-semibold text-gray-900 dark:text-gray-100">{r.title}</p>
          <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
            {r.price} {currency} ·{" "}
            <span
              className={
                r.verificationStatus === "verified"
                  ? "text-green-600 dark:text-green-400"
                  : r.verificationStatus === "rejected"
                    ? "text-red-500 dark:text-red-400"
                    : "text-yellow-600 dark:text-yellow-400"
              }
            >
              {r.verificationStatus}
            </span>{" "}
            · {r.listed ? "listed" : "unlisted"}
            {conversionPct !== null && ` · ${conversionPct.toFixed(1)}% conv.`}
          </p>
          <div className="mt-2 flex items-center gap-2">
            <div className="h-1.5 w-28 overflow-hidden rounded-full bg-gray-100 dark:bg-gray-700">
              <div
                className="h-full rounded-full bg-indigo-500"
                style={{ width: `${Math.min(100, Math.max(0, revenueSharePct)).toFixed(1)}%` }}
              />
            </div>
            <span className="text-[11px] text-gray-400 dark:text-gray-500">
              {revenueSharePct.toFixed(1)}% rev · {salesSharePct.toFixed(1)}% sales
            </span>
          </div>
        </div>
        <div className="shrink-0 text-right">
          <p className="text-sm font-semibold text-indigo-600 dark:text-indigo-400">
            {r.totalEarned} {currency}
          </p>
          <p className="text-xs text-gray-400 dark:text-gray-500">
            {r.totalSales} sale{r.totalSales !== 1 ? "s" : ""}
          </p>
        </div>
      </button>

      {open && (
        <div className="border-t border-gray-100 px-5 pb-4 dark:border-gray-700">
          <p className="mt-3 text-xs font-medium uppercase tracking-wide text-gray-500 dark:text-gray-400">
            Resource URL
          </p>
          <a
            href={r.accessUrl}
            target="_blank"
            rel="noreferrer"
            className="mt-1 block truncate text-xs text-indigo-500 hover:underline dark:text-indigo-400"
          >
            {r.accessUrl}
          </a>

          {r.recentPayments.length > 0 && (
            <>
              <p className="mt-4 text-xs font-medium uppercase tracking-wide text-gray-500 dark:text-gray-400">
                Recent payments
              </p>
              <ul className="mt-2 space-y-2">
                {r.recentPayments.map((p, i) => (
                  <PaymentRow key={i} payment={p} currency={currency} />
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function PaymentRow({ payment: p, currency }: { payment: RecentPayment; currency: string }) {
  return (
    <li className="flex items-center justify-between text-xs text-gray-600 dark:text-gray-300">
      <span className="font-mono">
        {p.payerAddress.slice(0, 8)}…{p.payerAddress.slice(-4)}
      </span>
      <span className="ml-2 font-medium text-gray-900 dark:text-gray-100">
        {p.amount} {currency}
      </span>
      <span className="ml-2 text-gray-400 dark:text-gray-500">
        {new Date(p.paidAt).toLocaleDateString()}
      </span>
    </li>
  );
}
