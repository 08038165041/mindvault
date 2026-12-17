import { sql } from "drizzle-orm";
import { rpc as StellarRpc } from "@stellar/stellar-sdk";
import { db } from "../db/client.js";
import { verifyDatabaseSchema } from "../db/schemaCheck.js";
import { config } from "../config.js";

export type DependencyStatus = "ok" | "error";

export interface DependencyCheck {
  status: DependencyStatus;
  latencyMs: number;
  reason?: string;
  error?: string;
  details?: Record<string, unknown>;
}

export async function probeDatabase(): Promise<DependencyCheck> {
  const start = Date.now();
  try {
    await db.execute(sql`SELECT 1`);
    return { status: "ok", latencyMs: Date.now() - start };
  } catch (err) {
    return {
      status: "error",
      latencyMs: Date.now() - start,
      error: err instanceof Error ? err.message : "Database probe failed",
    };
  }
}

export async function probeSchema(): Promise<DependencyCheck> {
  const start = Date.now();
  const result = await verifyDatabaseSchema();
  const latencyMs = Date.now() - start;

  if (result.aligned) {
    return {
      status: "ok",
      latencyMs,
      details: {
        expectedMigrations: result.expectedMigrationCount,
        appliedMigrations: result.appliedMigrationCount,
      },
    };
  }

  return {
    status: "error",
    latencyMs,
    reason: result.reason ?? "schema_drift",
    error: result.error ?? "Database schema drift detected",
    details: {
      missingTables: result.missingTables,
      missingColumns: result.missingColumns,
      missingEnums: result.missingEnums,
      missingEnumValues: result.missingEnumValues,
      pendingMigrations: result.pendingMigrations,
      expectedMigrations: result.expectedMigrationCount,
      appliedMigrations: result.appliedMigrationCount,
    },
  };
}

export async function probeSorobanRpc(): Promise<DependencyCheck> {
  const start = Date.now();
  try {
    const rpcServer = new StellarRpc.Server(config.SOROBAN_RPC_URL);
    const health = await rpcServer.getHealth();
    return {
      status: "ok",
      latencyMs: Date.now() - start,
      details: {
        latestLedger: health.latestLedger,
        oldestLedger: health.oldestLedger,
        ledgerRetentionWindow: health.ledgerRetentionWindow,
      },
    };
  } catch (err) {
    return {
      status: "error",
      latencyMs: Date.now() - start,
      error: err instanceof Error ? err.message : "Soroban RPC probe failed",
    };
  }
}
