import type { DependencyCheck, DependencyStatus } from "./probes.js";
import { isAccepting } from "./lifecycle.js";

export interface ReadinessResponseBody {
  status: DependencyStatus | "shutting_down";
  service: string;
  checks?: Record<string, DependencyCheck>;
  timestamp: string;
}

export interface ReadinessResult {
  httpStatus: 200 | 503;
  body: ReadinessResponseBody;
}

export type ReadinessStatus = DependencyStatus | "degraded";

export interface ReadinessEvaluation {
  status: ReadinessStatus;
  reason?: string;
}

export function overallReadinessStatus(checks: Record<string, DependencyCheck>): DependencyStatus {
  return Object.values(checks).every((c) => c.status === "ok") ? "ok" : "error";
}

export function evaluateReadiness(checks: Record<string, DependencyCheck>): ReadinessEvaluation {
  const entries = Object.values(checks);
  if (entries.every((c) => c.status === "ok")) {
    return { status: "ok" };
  }

  const schemaDrift = entries.find((c) => c.status === "error" && c.reason === "schema_drift");
  if (schemaDrift) {
    return { status: "degraded", reason: "schema_drift" };
  }

  return { status: "error" };
export function isReadyToAcceptTraffic(): boolean {
  return isAccepting();
}

/**
 * Evaluate readiness for `/ready` and `/health/ready`.
 * During graceful shutdown (`!isAccepting()`), returns 503 immediately without
 * probing downstream dependencies so load balancers stop routing new traffic.
 */
export async function evaluateReadiness(
  runProbes: () => Promise<Record<string, DependencyCheck>>,
): Promise<ReadinessResult> {
  if (!isReadyToAcceptTraffic()) {
    return {
      httpStatus: 503,
      body: {
        status: "shutting_down",
        service: "mindvault",
        timestamp: new Date().toISOString(),
      },
    };
  }

  const checks = await runProbes();
  const status = overallReadinessStatus(checks);
  const httpStatus = status === "ok" ? 200 : 503;

  return {
    httpStatus,
    body: {
      status,
      service: "mindvault",
      checks,
      timestamp: new Date().toISOString(),
    },
  };
}
