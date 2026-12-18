import React from "react";
import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  AnalyticsDashboard,
  buildAnalyticsCsv,
  deriveAnalyticsTimeSeries,
} from "./AnalyticsDashboard.js";
import { useAnalytics } from "../hooks/useAnalytics.js";
import type { AnalyticsData, AnalyticsTimeRange } from "../api/analytics.js";

const mockFetchAnalytics = vi.fn();

vi.mock("../api/analytics.js", async () => {
  const actual = await vi.importActual<typeof import("../api/analytics.js")>("../api/analytics.js");
  return {
    ...actual,
    fetchAnalytics: (...args: unknown[]) => mockFetchAnalytics(...args),
  };
});

function makeAnalytics(overrides: Partial<AnalyticsData> = {}): AnalyticsData {
  return {
    range: "30d",
    summary: {
      totalEarned: "12.5000",
      currency: "USDC",
      totalSales: 5,
      totalResources: 2,
      listedResources: 2,
      verification: { verified: 2, rejected: 0, pending: 0 },
    },
    timeSeries: [
      { date: "2026-04-10", revenue: 5.0, sales: 2 },
      { date: "2026-04-12", revenue: 7.5, sales: 3 },
    ],
    resources: [
      {
        id: "res_1",
        title: "Soroban Audit Checklist",
        price: "2.50",
        accessUrl: "https://api.example.com/resources/res_1",
        verificationStatus: "verified",
        listed: true,
        createdAt: "2026-04-01T00:00:00.000Z",
        totalSales: 4,
        totalEarned: "10.0000",
        views: 40,
        recentPayments: [
          { payerAddress: "GBUYER111111111111", amount: "2.50", paidAt: "2026-04-12T10:00:00.000Z" },
        ],
      },
      {
        id: "res_2",
        title: "x402 Agent Playbook",
        price: "2.50",
        accessUrl: "https://api.example.com/resources/res_2",
        verificationStatus: "verified",
        listed: true,
        createdAt: "2026-04-02T00:00:00.000Z",
        totalSales: 1,
        totalEarned: "2.5000",
        views: 25,
        recentPayments: [
          { payerAddress: "GBUYER222222222222", amount: "2.50", paidAt: "2026-04-10T10:00:00.000Z" },
        ],
      },
    ],
    ...overrides,
  };
}

describe("useAnalytics (#375)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("cancels stale in-flight requests via AbortController when switching time ranges", async () => {
    const signals: AbortSignal[] = [];
    let resolve30d!: (d: AnalyticsData) => void;
    let resolve7d!: (d: AnalyticsData) => void;

    mockFetchAnalytics.mockImplementation(
      (_apiKey: string, opts?: { range?: AnalyticsTimeRange; signal?: AbortSignal }) => {
        if (opts?.signal) signals.push(opts.signal);
        if (opts?.range === "7d") {
          return new Promise<AnalyticsData>((resolve) => {
            resolve7d = resolve;
          });
        }
        return new Promise<AnalyticsData>((resolve) => {
          resolve30d = resolve;
        });
      },
    );

    const { result } = renderHook(() => useAnalytics("mv_test_key"));

    expect(mockFetchAnalytics).toHaveBeenCalledWith(
      "mv_test_key",
      expect.objectContaining({ range: "30d" }),
    );
    expect(signals[0]?.aborted).toBe(false);

    // Switch time range before 30d finishes
    act(() => {
      result.current.setRange("7d");
    });

    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);

    // Resolve stale 30d response after abort — must be ignored
    await act(async () => {
      resolve30d(
        makeAnalytics({
          range: "30d",
          summary: { ...makeAnalytics().summary, totalEarned: "999.0000" },
        }),
      );
    });
    expect(result.current.data).toBeNull();

    // Resolve current 7d response
    await act(async () => {
      resolve7d(
        makeAnalytics({
          range: "7d",
          summary: { ...makeAnalytics().summary, totalEarned: "5.0000", totalSales: 2 },
        }),
      );
    });

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
      expect(result.current.data?.summary.totalEarned).toBe("5.0000");
    });
  });

  it("supports reload retry after an error", async () => {
    mockFetchAnalytics.mockRejectedValueOnce(new Error("Service unavailable"));
    const { result } = renderHook(() => useAnalytics("mv_test_key"));

    await waitFor(() => {
      expect(result.current.error).toBe("Service unavailable");
    });

    mockFetchAnalytics.mockResolvedValueOnce(makeAnalytics());
    act(() => {
      result.current.reload();
    });

    await waitFor(() => {
      expect(result.current.error).toBeNull();
      expect(result.current.data?.summary.totalSales).toBe(5);
    });
  });
});

describe("AnalyticsDashboard (#375)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders KPI cards, responsive SVG charts, and toggles to keyboard-navigable data table", async () => {
    mockFetchAnalytics.mockResolvedValue(makeAnalytics());

    const user = userEvent.setup();
    render(<AnalyticsDashboard apiKey="mv_test_key" />);

    await waitFor(() => {
      expect(screen.getByText("12.5000 USDC")).toBeInTheDocument();
    });

    expect(screen.getByText("Soroban Audit Checklist")).toBeInTheDocument();
    expect(screen.getByText(/80\.0% rev/i)).toBeInTheDocument();
    expect(screen.getByText(/10\.0% conv\./i)).toBeInTheDocument();

    // Accessible SVG charts are rendered by default
    expect(screen.getByRole("img", { name: /revenue trend chart/i })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: /sales volume chart/i })).toBeInTheDocument();

    // Toggle to accessible keyboard-navigable data table
    await user.click(screen.getByRole("button", { name: /data table/i }));
    const table = screen.getByRole("table", { name: /revenue and sales volume data table/i });
    expect(table).toBeInTheDocument();
    expect(screen.getByText("2026-04-10")).toBeInTheDocument();
    expect(screen.getByText("2026-04-12")).toBeInTheDocument();
  });

  it("switches time ranges, updates KPI cards, and shows partial-error retry UI on refresh failure", async () => {
    mockFetchAnalytics.mockResolvedValueOnce(makeAnalytics());

    const user = userEvent.setup();
    render(<AnalyticsDashboard apiKey="mv_test_key" />);

    await waitFor(() => {
      expect(screen.getByText("12.5000 USDC")).toBeInTheDocument();
    });

    // Switch to 90D and simulate failure -> partial-error banner keeps old data visible + offers Retry
    mockFetchAnalytics.mockRejectedValueOnce(new Error("Gateway timeout"));
    await user.click(screen.getByRole("button", { name: "90D" }));

    await waitFor(() => {
      expect(screen.getByTestId("analytics-partial-error")).toHaveTextContent(/gateway timeout/i);
    });
    expect(screen.getByText("12.5000 USDC")).toBeInTheDocument();

    // Click Retry -> recovers cleanly with 90D data
    mockFetchAnalytics.mockResolvedValueOnce(
      makeAnalytics({
        range: "90d",
        summary: { ...makeAnalytics().summary, totalEarned: "42.0000", totalSales: 14 },
      }),
    );
    await user.click(screen.getByRole("button", { name: /retry/i }));

    await waitFor(() => {
      expect(screen.getByText("42.0000 USDC")).toBeInTheDocument();
      expect(screen.queryByTestId("analytics-partial-error")).not.toBeInTheDocument();
    });
  });

  it("renders full error retry UI when initial fetch fails", async () => {
    mockFetchAnalytics.mockRejectedValueOnce(new Error("Unauthorized"));

    const user = userEvent.setup();
    render(<AnalyticsDashboard apiKey="mv_bad_key" />);

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(/unauthorized/i);
    });

    mockFetchAnalytics.mockResolvedValueOnce(makeAnalytics());
    await user.click(screen.getByRole("button", { name: /retry/i }));

    await waitFor(() => {
      expect(screen.getByText("12.5000 USDC")).toBeInTheDocument();
    });
  });

  it("renders dedicated zero-sales empty state and lets creator switch to all-time", async () => {
    mockFetchAnalytics.mockResolvedValueOnce(
      makeAnalytics({
        summary: {
          totalEarned: "0.0000",
          currency: "USDC",
          totalSales: 0,
          totalResources: 1,
          listedResources: 1,
          verification: { verified: 1, rejected: 0, pending: 0 },
        },
        timeSeries: [],
        resources: [
          {
            ...makeAnalytics().resources[0],
            totalSales: 0,
            totalEarned: "0.0000",
            recentPayments: [],
          },
        ],
      }),
    );

    const user = userEvent.setup();
    render(<AnalyticsDashboard apiKey="mv_test_key" />);

    await waitFor(() => {
      expect(screen.getByTestId("analytics-zero-sales")).toBeInTheDocument();
    });

    mockFetchAnalytics.mockResolvedValueOnce(makeAnalytics({ range: "all" }));
    await user.click(screen.getByRole("button", { name: /view all time/i }));

    await waitFor(() => {
      expect(mockFetchAnalytics).toHaveBeenLastCalledWith(
        "mv_test_key",
        expect.objectContaining({ range: "all" }),
      );
      expect(screen.getByText("12.5000 USDC")).toBeInTheDocument();
    });
  });

  it("exports formula-safe analytics CSV and derives time series from recentPayments", async () => {
    const derived = deriveAnalyticsTimeSeries(makeAnalytics({ timeSeries: undefined }));
    expect(derived).toEqual([
      { date: "2026-04-10", revenue: 2.5, sales: 1 },
      { date: "2026-04-12", revenue: 2.5, sales: 1 },
    ]);

    const csv = buildAnalyticsCsv(
      makeAnalytics({
        resources: [
          {
            ...makeAnalytics().resources[0],
            title: "=SUM(A1:A10)",
          },
        ],
      }),
      "30d",
    );
    expect(csv).toContain("'=SUM(A1:A10)");

    const createObjectUrlSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:analytics");
    const revokeObjectUrlSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    mockFetchAnalytics.mockResolvedValue(makeAnalytics());
    const user = userEvent.setup();
    render(<AnalyticsDashboard apiKey="mv_test_key" />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /export csv/i })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: /export csv/i }));

    expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(revokeObjectUrlSpy).toHaveBeenCalledTimes(1);

    createObjectUrlSpy.mockRestore();
    revokeObjectUrlSpy.mockRestore();
    clickSpy.mockRestore();
  });
});
