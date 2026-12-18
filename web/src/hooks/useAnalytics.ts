import { useState, useEffect, useCallback } from "react";
import {
  fetchAnalytics,
  type AnalyticsData,
  type AnalyticsTimeRange,
} from "../api/analytics.js";

export interface UseAnalyticsResult {
  data: AnalyticsData | null;
  range: AnalyticsTimeRange;
  setRange: (next: AnalyticsTimeRange) => void;
  loading: boolean;
  error: string | null;
  reload: () => void;
}

function isAbortError(err: unknown): boolean {
  if (err instanceof DOMException && err.name === "AbortError") return true;
  if (err instanceof Error && err.name === "AbortError") return true;
  return false;
}

/**
 * Loads creator analytics for the selected time range (`7d`, `30d`, `90d`, `all`).
 * Cancels stale in-flight requests via AbortController whenever the range or API
 * key changes, and retains previous data during refreshes so partial-error UI
 * can recover cleanly.
 */
export function useAnalytics(
  apiKey: string,
  initialRange: AnalyticsTimeRange = "30d",
): UseAnalyticsResult {
  const [range, setRange] = useState<AnalyticsTimeRange>(initialRange);
  const [data, setData] = useState<AnalyticsData | null>(null);
  const [loading, setLoading] = useState<boolean>(Boolean(apiKey));
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  const reload = useCallback(() => {
    setReloadTick((t) => t + 1);
  }, []);

  useEffect(() => {
    if (!apiKey) {
      setLoading(false);
      setData(null);
      setError(null);
      return;
    }

    const controller = new AbortController();
    setLoading(true);
    setError(null);

    fetchAnalytics(apiKey, { range, signal: controller.signal })
      .then((res) => {
        if (controller.signal.aborted) return;
        setData(res);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || isAbortError(err)) return;
        setError(err instanceof Error ? err.message : "Failed to load analytics");
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      });

    return () => {
      controller.abort();
    };
  }, [apiKey, range, reloadTick]);

  return { data, range, setRange, loading, error, reload };
}
