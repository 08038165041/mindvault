const API_BASE = import.meta.env.VITE_API_URL ?? "";

export const ANALYTICS_TIME_RANGES = ["7d", "30d", "90d", "all"] as const;
export type AnalyticsTimeRange = (typeof ANALYTICS_TIME_RANGES)[number];

export interface RecentPayment {
  payerAddress: string;
  amount: string;
  paidAt: string;
}

export interface AnalyticsTimePoint {
  /** ISO calendar date (YYYY-MM-DD). */
  date: string;
  /** Revenue earned in USDC on this date. */
  revenue: number;
  /** Number of completed sales on this date. */
  sales: number;
}

export interface ResourceStat {
  id: string;
  title: string;
  price: string;
  accessUrl: string;
  verificationStatus: string;
  listed: boolean;
  createdAt: string;
  totalSales: number;
  totalEarned: string;
  /** Optional resource preview views for conversion-rate calculation. */
  views?: number;
  /** Optional precomputed conversion rate percentage (0-100). */
  conversionRate?: number;
  recentPayments: RecentPayment[];
}

export interface AnalyticsData {
  range?: AnalyticsTimeRange;
  summary: {
    totalEarned: string;
    currency: string;
    totalSales: number;
    totalResources: number;
    listedResources: number;
    verification: { verified: number; rejected: number; pending: number };
  };
  /** Optional server-provided time series; derived from payments when absent. */
  timeSeries?: AnalyticsTimePoint[];
  resources: ResourceStat[];
}

export interface FetchAnalyticsOptions {
  range?: AnalyticsTimeRange;
  signal?: AbortSignal;
}

export async function fetchAnalytics(
  apiKey: string,
  options: FetchAnalyticsOptions = {},
): Promise<AnalyticsData> {
  const { range = "30d", signal } = options;
  const params = new URLSearchParams();
  params.set("range", range);

  const res = await fetch(`${API_BASE}/publishers/me/analytics?${params.toString()}`, {
    headers: { "x-api-key": apiKey },
    signal,
  });
  if (!res.ok) throw new Error("Failed to load analytics");
  return res.json();
}
