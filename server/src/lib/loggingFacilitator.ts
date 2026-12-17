import { HTTPFacilitatorClient } from "@x402/core/server";
import type {
  PaymentPayload,
  PaymentRequirements,
  SettleResponse,
  VerifyResponse,
} from "@x402/core/types";
import * as loggerMod from "./logger.js";
import {
  classifyFacilitatorError,
  normalizeX402Route,
  x402FacilitatorErrors,
  x402SettlementDuration,
} from "./metrics.js";

function summarizeVerify(result: VerifyResponse): Record<string, unknown> {
  const r = result as VerifyResponse & {
    isValid?: boolean;
    valid?: boolean;
    invalidReason?: string;
    error?: string;
  };
  return {
    isValid: r.isValid ?? r.valid,
    invalidReason: r.invalidReason,
    error: r.error,
  };
}

function summarizeSettle(result: SettleResponse): Record<string, unknown> {
  const r = result as SettleResponse & {
    success?: boolean;
    error?: string;
    transaction?: string;
    txHash?: string;
  };
  return {
    success: r.success,
    error: r.error,
    transaction: r.transaction,
    txHash: r.txHash,
  };
}

function resolveBoundedRoute(
  paymentRequirements: PaymentRequirements,
): ReturnType<typeof normalizeX402Route> {
  const ctxRoute =
    typeof loggerMod.getRequestRoute === "function" ? loggerMod.getRequestRoute() : undefined;
  const reqResource = (paymentRequirements as PaymentRequirements & { resource?: string })
    ?.resource;
  return normalizeX402Route(ctxRoute ?? reqResource);
}

/**
 * HTTPFacilitatorClient wrapper that logs verify/settle outcomes with the active request id
 * and records bounded-cardinality Prometheus metrics for settlement latency and facilitator errors.
 */
export function createLoggingFacilitatorClient(url: string): HTTPFacilitatorClient {
  const inner = new HTTPFacilitatorClient({ url });

  return {
    url: inner.url,
    async getSupported(...args: Parameters<HTTPFacilitatorClient["getSupported"]>) {
      try {
        return await inner.getSupported(...args);
      } catch (err) {
        x402FacilitatorErrors.inc({
          operation: "supported",
          reason: classifyFacilitatorError(err),
        });
        throw err;
      }
    },
    async verify(
      paymentPayload: PaymentPayload,
      paymentRequirements: PaymentRequirements,
    ): Promise<VerifyResponse> {
      const log = loggerMod.getLogger();
      const network = paymentRequirements.network;
      log.info({ event: "x402_verify", phase: "start", network }, "x402 verify");
      try {
        const result = await inner.verify(paymentPayload, paymentRequirements);
        const summary = summarizeVerify(result);
        log.info({ event: "x402_verify", phase: "complete", network, ...summary }, "x402 verify");
        if (summary.error) {
          x402FacilitatorErrors.inc({ operation: "verify", reason: "rejected" });
        }
        return result;
      } catch (err) {
        x402FacilitatorErrors.inc({
          operation: "verify",
          reason: classifyFacilitatorError(err),
        });
        log.error({ event: "x402_verify", phase: "error", network, err }, "x402 verify failed");
        throw err;
      }
    },
    async settle(
      paymentPayload: PaymentPayload,
      paymentRequirements: PaymentRequirements,
    ): Promise<SettleResponse> {
      const log = loggerMod.getLogger();
      const network = paymentRequirements.network;
      const route = resolveBoundedRoute(paymentRequirements);
      const startNs = process.hrtime.bigint();
      log.info({ event: "x402_settle", phase: "start", network, route }, "x402 settle");
      try {
        const result = await inner.settle(paymentPayload, paymentRequirements);
        const summary = summarizeSettle(result);
        const durationSeconds = Number(process.hrtime.bigint() - startNs) / 1e9;
        const outcome = summary.success === false ? "failed" : "success";

        x402SettlementDuration.observe({ route, outcome }, durationSeconds);
        if (outcome === "failed") {
          x402FacilitatorErrors.inc({ operation: "settle", reason: "rejected" });
        }

        log.info(
          {
            event: "x402_settle",
            phase: "complete",
            network,
            route,
            outcome,
            durationMs: Math.round(durationSeconds * 1000),
            ...summary,
          },
          "x402 settle",
        );
        return result;
      } catch (err) {
        const durationSeconds = Number(process.hrtime.bigint() - startNs) / 1e9;
        const reason = classifyFacilitatorError(err);
        x402SettlementDuration.observe({ route, outcome: "error" }, durationSeconds);
        x402FacilitatorErrors.inc({ operation: "settle", reason });

        log.error(
          { event: "x402_settle", phase: "error", network, route, reason, err },
          "x402 settle failed",
        );
        throw err;
      }
    },
  } as HTTPFacilitatorClient;
}
