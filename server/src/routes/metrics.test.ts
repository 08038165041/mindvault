import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import {
  updateDbPoolMetrics,
  x402FacilitatorErrors,
  x402SettlementDuration,
} from "../lib/metrics.js";

const mockConfig = vi.hoisted(() => ({
  METRICS_TOKEN: undefined as string | undefined,
  METRICS_ALLOWED_CIDRS: undefined as string | undefined,
}));

vi.mock("../config.js", () => ({
  config: mockConfig,
}));

import metricsRouter, { isIpAllowedByCidrs } from "./metrics.js";

function createTestApp() {
  const app = express();
  app.use(metricsRouter);
  return app;
}

describe("GET /metrics — Prometheus exposition & auth guard (#359)", () => {
  beforeEach(() => {
    mockConfig.METRICS_TOKEN = undefined;
    mockConfig.METRICS_ALLOWED_CIDRS = undefined;
    x402SettlementDuration.reset();
    x402FacilitatorErrors.reset();
    updateDbPoolMetrics({ total: 4, idle: 2, waiting: 1 });
  });

  it("exposes valid Prometheus exposition format with x402 and DB pool metrics", async () => {
    x402SettlementDuration.observe({ route: "/resources/:id", outcome: "success" }, 0.42);
    x402FacilitatorErrors.inc({ operation: "settle", reason: "timeout" });

    const res = await request(createTestApp()).get("/metrics");

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("text/plain");
    expect(res.text).toContain("# HELP x402_settlement_duration_seconds");
    expect(res.text).toContain("# TYPE x402_settlement_duration_seconds histogram");
    expect(res.text).toContain(
      'x402_settlement_duration_seconds_count{route="/resources/:id",outcome="success"} 1',
    );
    expect(res.text).toContain("# TYPE x402_facilitator_errors_total counter");
    expect(res.text).toContain(
      'x402_facilitator_errors_total{operation="settle",reason="timeout"} 1',
    );
    expect(res.text).toContain("# TYPE db_pool_connections gauge");
    expect(res.text).toContain('db_pool_connections{state="total"} 4');
    expect(res.text).toContain('db_pool_connections{state="idle"} 2');
    expect(res.text).toContain('db_pool_connections{state="waiting"} 1');
  });

  it("returns 401 when METRICS_TOKEN is configured and request is unauthenticated", async () => {
    mockConfig.METRICS_TOKEN = "super-secret-metrics-token";

    const res = await request(createTestApp()).get("/metrics");

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "Unauthorized" });
  });

  it("returns 401 when METRICS_TOKEN is configured and bearer token is wrong", async () => {
    mockConfig.METRICS_TOKEN = "super-secret-metrics-token";

    const res = await request(createTestApp())
      .get("/metrics")
      .set("Authorization", "Bearer wrong-token");

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "Unauthorized" });
  });

  it("allows access when a valid Bearer token is provided", async () => {
    mockConfig.METRICS_TOKEN = "super-secret-metrics-token";

    const res = await request(createTestApp())
      .get("/metrics")
      .set("Authorization", "Bearer super-secret-metrics-token");

    expect(res.status).toBe(200);
    expect(res.text).toContain('db_pool_connections{state="total"} 4');
  });

  it("allows access when a valid ?token= query parameter is provided", async () => {
    mockConfig.METRICS_TOKEN = "super-secret-metrics-token";

    const res = await request(createTestApp()).get("/metrics?token=super-secret-metrics-token");

    expect(res.status).toBe(200);
    expect(res.text).toContain('db_pool_connections{state="idle"} 2');
  });

  it("allows access without a token when client IP matches METRICS_ALLOWED_CIDRS", async () => {
    mockConfig.METRICS_TOKEN = "super-secret-metrics-token";
    mockConfig.METRICS_ALLOWED_CIDRS = "127.0.0.1/32,::1/128";

    const res = await request(createTestApp()).get("/metrics");

    expect(res.status).toBe(200);
    expect(res.text).toContain("db_pool_connections");
  });

  it("rejects requests outside METRICS_ALLOWED_CIDRS when no valid token is supplied", async () => {
    mockConfig.METRICS_TOKEN = "super-secret-metrics-token";
    mockConfig.METRICS_ALLOWED_CIDRS = "10.99.0.0/16";

    const res = await request(createTestApp()).get("/metrics");

    expect(res.status).toBe(401);
  });
});

describe("isIpAllowedByCidrs", () => {
  it("matches IPv4 addresses and IPv4-mapped IPv6 addresses against IPv4 CIDRs", () => {
    expect(isIpAllowedByCidrs("10.24.0.5", "10.0.0.0/8")).toBe(true);
    expect(isIpAllowedByCidrs("::ffff:10.24.0.5", "10.0.0.0/8")).toBe(true);
    expect(isIpAllowedByCidrs("192.168.1.5", "10.0.0.0/8")).toBe(false);
  });

  it("matches IPv6 addresses against IPv6 CIDRs", () => {
    expect(isIpAllowedByCidrs("::1", "::1/128")).toBe(true);
    expect(isIpAllowedByCidrs("fd12:3456::1", "fc00::/7")).toBe(true);
    expect(isIpAllowedByCidrs("2001:4860:4860::8888", "fc00::/7")).toBe(false);
  });
});
