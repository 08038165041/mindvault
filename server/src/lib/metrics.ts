import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from "prom-client";

export const metricsRegistry = new Registry();

collectDefaultMetrics({ register: metricsRegistry });

export type DbPoolState = "total" | "idle" | "waiting";
export type X402RouteLabel = "/resources/:id" | "/verify-content" | "other";
export type X402SettlementOutcome = "success" | "failed" | "error";
export type X402FacilitatorOperation = "verify" | "settle" | "supported";
export type X402FacilitatorErrorReason =
  "timeout" | "network" | "http_4xx" | "http_5xx" | "rejected" | "unknown";

// DB pool saturation gauges (labeled + legacy individual gauges kept in sync)
export const dbPoolConnections = new Gauge({
  name: "db_pool_connections",
  help: "Database connection pool counts by state (total, idle, waiting)",
  labelNames: ["state"] as const,
  registers: [metricsRegistry],
});

export const dbPoolTotal = new Gauge({
  name: "db_pool_connections_total",
  help: "Total open database connections in the pool",
  registers: [metricsRegistry],
});

export const dbPoolIdle = new Gauge({
  name: "db_pool_connections_idle",
  help: "Idle database connections in the pool",
  registers: [metricsRegistry],
});

export const dbPoolWaiting = new Gauge({
  name: "db_pool_connections_waiting",
  help: "Queries waiting for an available database connection",
  registers: [metricsRegistry],
});

/** Update all DB pool gauges atomically with bounded non-negative values. */
export function updateDbPoolMetrics(stats: { total: number; idle: number; waiting: number }): void {
  const total = Math.max(0, Math.floor(stats.total));
  const idle = Math.max(0, Math.min(total, Math.floor(stats.idle)));
  const waiting = Math.max(0, Math.floor(stats.waiting));

  dbPoolConnections.set({ state: "total" }, total);
  dbPoolConnections.set({ state: "idle" }, idle);
  dbPoolConnections.set({ state: "waiting" }, waiting);
  dbPoolTotal.set(total);
  dbPoolIdle.set(idle);
  dbPoolWaiting.set(waiting);
}

// Initialize pool gauges so they appear immediately in Prometheus scrapes.
updateDbPoolMetrics({ total: 0, idle: 0, waiting: 0 });

// x402 payment settlement latency histogram (bounded route & outcome cardinality)
export const x402SettlementDuration = new Histogram({
  name: "x402_settlement_duration_seconds",
  help: "Duration of x402 payment settlements in seconds",
  labelNames: ["route", "outcome"] as const,
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
  registers: [metricsRegistry],
});

// x402 facilitator error counter (bounded operation & reason cardinality)
export const x402FacilitatorErrors = new Counter({
  name: "x402_facilitator_errors_total",
  help: "Total errors encountered while communicating with the x402 facilitator",
  labelNames: ["operation", "reason"] as const,
  registers: [metricsRegistry],
});

/**
 * Normalize an incoming HTTP path or resource URL to a strictly bounded x402 route label
 * so high-cardinality resource IDs never leak into Prometheus series.
 */
export function normalizeX402Route(rawRoute?: string): X402RouteLabel {
  if (!rawRoute) return "other";

  let pathname = rawRoute.trim();
  if (/^https?:\/\//i.test(pathname)) {
    try {
      pathname = new URL(pathname).pathname;
    } catch {
      return "other";
    }
  }

  // Strip query string if present
  const qIdx = pathname.indexOf("?");
  if (qIdx !== -1) pathname = pathname.slice(0, qIdx);

  if (pathname === "/verify-content" || pathname.startsWith("/verify-content/")) {
    return "/verify-content";
  }

  if (/^\/resources\/[^/]+$/.test(pathname)) {
    return "/resources/:id";
  }

  return "other";
}

/**
 * Map arbitrary facilitator errors to a small bounded set of metric reasons.
 */
export function classifyFacilitatorError(err: unknown): X402FacilitatorErrorReason {
  if (!err || typeof err !== "object") return "unknown";

  const candidate = err as {
    name?: string;
    code?: string;
    status?: number;
    statusCode?: number;
    message?: string;
    cause?: { code?: string; name?: string };
  };

  const status = candidate.status ?? candidate.statusCode;
  if (typeof status === "number") {
    if (status >= 500) return "http_5xx";
    if (status >= 400) return "http_4xx";
  }

  const name = (candidate.name ?? "").toLowerCase();
  const code = (candidate.code ?? candidate.cause?.code ?? "").toUpperCase();
  const msg = (candidate.message ?? "").toLowerCase();

  if (
    name.includes("timeout") ||
    name === "aborterror" ||
    code === "ETIMEDOUT" ||
    code === "UND_ERR_HEADERS_TIMEOUT" ||
    code === "UND_ERR_CONNECT_TIMEOUT" ||
    msg.includes("timeout") ||
    msg.includes("timed out")
  ) {
    return "timeout";
  }

  if (
    code === "ECONNREFUSED" ||
    code === "ECONNRESET" ||
    code === "ENOTFOUND" ||
    code === "EAI_AGAIN" ||
    code === "EHOSTUNREACH" ||
    msg.includes("fetch failed") ||
    msg.includes("network") ||
    msg.includes("socket hang up")
  ) {
    return "network";
  }

  if (/\b5\d\d\b/.test(msg)) return "http_5xx";
  if (/\b4\d\d\b/.test(msg)) return "http_4xx";

  return "unknown";
}

// HTTP request duration
export const httpRequestDuration = new Histogram({
  name: "http_request_duration_seconds",
  help: "HTTP request duration in seconds",
  labelNames: ["method", "route", "status_code"] as const,
  buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [metricsRegistry],
});

// Rate-limit rejections
export const rateLimitCounter = new Counter({
  name: "http_rate_limit_rejections_total",
  help: "Total requests rejected by rate limiting",
  labelNames: ["limiter"] as const,
  registers: [metricsRegistry],
});

// Cache hits/misses
export const cacheHits = new Counter({
  name: "cache_hits_total",
  help: "Total cache hits",
  labelNames: ["cache"] as const,
  registers: [metricsRegistry],
});

export const cacheMisses = new Counter({
  name: "cache_misses_total",
  help: "Total cache misses",
  labelNames: ["cache"] as const,
  registers: [metricsRegistry],
});

// On-chain receipt reconciliation (#365)
export const reconciliationDiscrepancies = new Gauge({
  name: "reconciliation_discrepancies",
  help: "Number of receipt reconciliation discrepancies detected in the latest audit run",
  labelNames: ["kind"] as const,
  registers: [metricsRegistry],
});

export const reconciliationCheckedPayments = new Gauge({
  name: "reconciliation_checked_payments",
  help: "Total Postgres payments inspected in the latest receipt reconciliation run",
  registers: [metricsRegistry],
});

export const reconciliationLastRunTimestamp = new Gauge({
  name: "reconciliation_last_run_timestamp_seconds",
  help: "Unix timestamp (seconds) of the last completed receipt reconciliation run",
// OpenRouter verification latency, spend, and circuit-breaker metrics (#357)
export const openrouterLatencySeconds = new Histogram({
  name: "openrouter_request_duration_seconds",
  help: "OpenRouter verification request duration in seconds",
  labelNames: ["model", "outcome"] as const,
  buckets: [0.1, 0.25, 0.5, 1, 2.5, 5, 10, 15, 30],
  registers: [metricsRegistry],
});

export const openrouterSpendUsdTotal = new Gauge({
  name: "openrouter_spend_usd_total",
  help: "Cumulative estimated USD spend on OpenRouter verification calls",
  labelNames: ["model"] as const,
  registers: [metricsRegistry],
});

export const openrouterCircuitState = new Gauge({
  name: "openrouter_circuit_state",
  help: "OpenRouter circuit breaker state (0 = closed, 1 = half-open, 2 = open)",
  registers: [metricsRegistry],
});

export const openrouterRequestsTotal = new Counter({
  name: "openrouter_requests_total",
  help: "Total OpenRouter verification requests by outcome",
  labelNames: ["model", "outcome"] as const,
  registers: [metricsRegistry],
});
