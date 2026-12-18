import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from "prom-client";

export const metricsRegistry = new Registry();

collectDefaultMetrics({ register: metricsRegistry });

// DB pool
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
