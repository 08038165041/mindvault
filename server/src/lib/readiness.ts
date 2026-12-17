import type { DependencyCheck, DependencyStatus } from "./probes.js";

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
}
