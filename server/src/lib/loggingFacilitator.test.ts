import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { metricsRegistry, x402FacilitatorErrors, x402SettlementDuration } from "./metrics.js";

const mockVerify = vi.fn();
const mockSettle = vi.fn();
const mockGetSupported = vi.fn();
let mockRoute: string | undefined;

vi.mock("@x402/core/server", () => ({
  HTTPFacilitatorClient: class {
    url = "https://facilitator.test";
    verify = mockVerify;
    settle = mockSettle;
    getSupported = mockGetSupported;
  },
}));

vi.mock("./logger.js", () => ({
  getLogger: () => ({
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
  }),
  getRequestRoute: () => mockRoute,
}));

describe("createLoggingFacilitatorClient", () => {
  beforeEach(() => {
    mockVerify.mockReset();
    mockSettle.mockReset();
    mockGetSupported.mockReset();
    mockRoute = undefined;
    x402SettlementDuration.reset();
    x402FacilitatorErrors.reset();
  });

  it("logs verify outcomes without incrementing errors on valid verify", async () => {
    mockVerify.mockResolvedValue({ isValid: true });
    const { createLoggingFacilitatorClient } = await import("./loggingFacilitator.js");
    const client = createLoggingFacilitatorClient("https://facilitator.test");

    await client.verify(
      {} as PaymentPayload,
      { network: "stellar:testnet" } as unknown as PaymentRequirements,
    );

    expect(mockVerify).toHaveBeenCalled();
    const errorMetric = await x402FacilitatorErrors.get();
    expect(errorMetric.values).toEqual([]);
  });

  it("increments x402_facilitator_errors_total when verify throws a timeout error", async () => {
    const timeoutErr = Object.assign(new Error("request timed out"), { name: "TimeoutError" });
    mockVerify.mockRejectedValue(timeoutErr);
    const { createLoggingFacilitatorClient } = await import("./loggingFacilitator.js");
    const client = createLoggingFacilitatorClient("https://facilitator.test");

    await expect(
      client.verify(
        {} as PaymentPayload,
        { network: "stellar:testnet" } as unknown as PaymentRequirements,
      ),
    ).rejects.toThrow("request timed out");

    const errorMetric = await x402FacilitatorErrors.get();
    expect(errorMetric.values).toContainEqual(
      expect.objectContaining({
        labels: { operation: "verify", reason: "timeout" },
        value: 1,
      }),
    );
  });

  it("records x402_settlement_duration_seconds with bounded route label on successful settle", async () => {
    mockRoute = "/resources/cuid_high_cardinality_12345";
    mockSettle.mockResolvedValue({ success: true, transaction: "abc123" });
    const { createLoggingFacilitatorClient } = await import("./loggingFacilitator.js");
    const client = createLoggingFacilitatorClient("https://facilitator.test");

    await client.settle(
      {} as PaymentPayload,
      { network: "stellar:testnet" } as unknown as PaymentRequirements,
    );

    expect(mockSettle).toHaveBeenCalled();

    const output = await metricsRegistry.metrics();
    expect(output).toContain(
      'x402_settlement_duration_seconds_count{route="/resources/:id",outcome="success"} 1',
    );
    expect(output).not.toContain("cuid_high_cardinality_12345");
  });

  it("records failed outcome and increments facilitator error counter when settle returns success=false", async () => {
    mockRoute = "/verify-content";
    mockSettle.mockResolvedValue({ success: false, error: "insufficient_funds" });
    const { createLoggingFacilitatorClient } = await import("./loggingFacilitator.js");
    const client = createLoggingFacilitatorClient("https://facilitator.test");

    await client.settle(
      {} as PaymentPayload,
      { network: "stellar:testnet" } as unknown as PaymentRequirements,
    );

    const output = await metricsRegistry.metrics();
    expect(output).toContain(
      'x402_settlement_duration_seconds_count{route="/verify-content",outcome="failed"} 1',
    );
    expect(output).toContain(
      'x402_facilitator_errors_total{operation="settle",reason="rejected"} 1',
    );
  });

  it("records error outcome and network error counter when settle throws", async () => {
    mockRoute = "/resources/abc";
    const netErr = Object.assign(new Error("fetch failed"), { code: "ECONNREFUSED" });
    mockSettle.mockRejectedValue(netErr);
    const { createLoggingFacilitatorClient } = await import("./loggingFacilitator.js");
    const client = createLoggingFacilitatorClient("https://facilitator.test");

    await expect(
      client.settle(
        {} as PaymentPayload,
        { network: "stellar:testnet" } as unknown as PaymentRequirements,
      ),
    ).rejects.toThrow("fetch failed");

    const output = await metricsRegistry.metrics();
    expect(output).toContain(
      'x402_settlement_duration_seconds_count{route="/resources/:id",outcome="error"} 1',
    );
    expect(output).toContain(
      'x402_facilitator_errors_total{operation="settle",reason="network"} 1',
    );
  });
});
