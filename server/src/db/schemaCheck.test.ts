import { describe, expect, it, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";
import { index, pgEnum, pgTable, text } from "drizzle-orm/pg-core";
import * as actualSchema from "./schema.js";
import {
  extractExpectedSchema,
  loadMigrationJournal,
  verifyDatabaseSchema,
  verifyMigrationsMatchSchema,
  type QueryExecutor,
} from "./schemaCheck.js";

const mockProbes = vi.hoisted(() => ({
  probeDatabase: vi.fn(),
  probeSchema: vi.fn(),
  probeSorobanRpc: vi.fn(),
}));

vi.mock("../lib/probes.js", () => ({
  probeDatabase: mockProbes.probeDatabase,
  probeSchema: mockProbes.probeSchema,
  probeSorobanRpc: mockProbes.probeSorobanRpc,
}));

import healthRouter from "../routes/health.js";

function buildAlignedRows() {
  const expected = extractExpectedSchema(actualSchema);
  const { entries } = loadMigrationJournal();

  const columnRows: Array<Record<string, unknown>> = [];
  for (const [tableName, spec] of Object.entries(expected.tables)) {
    for (const col of spec.columns) {
      columnRows.push({ table_name: tableName, column_name: col });
    }
  }

  const enumRows: Array<Record<string, unknown>> = [];
  for (const [enumName, vals] of Object.entries(expected.enums)) {
    for (const val of vals) {
      enumRows.push({ enum_name: enumName, enum_value: val });
    }
  }

  const migrationRows = entries.map((entry) => ({
    hash: entry.hash,
    created_at: String(entry.when),
  }));

  return { columnRows, enumRows, migrationRows, entries };
}

function makeMockExecutor(
  columnRows: Array<Record<string, unknown>>,
  enumRows: Array<Record<string, unknown>>,
  migrationRows: Array<Record<string, unknown>> | Error,
): QueryExecutor {
  let callIndex = 0;
  return vi.fn(async () => {
    const idx = callIndex++;
    if (idx === 0) return columnRows;
    if (idx === 1) return enumRows;
    if (migrationRows instanceof Error) throw migrationRows;
    return migrationRows;
  });
}

describe("verifyMigrationsMatchSchema — offline db:check (#366)", () => {
  it("passes when server/src/db/schema.ts aligns with journaled SQL migrations", () => {
    const result = verifyMigrationsMatchSchema();

    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.missingTables).toEqual([]);
    expect(result.missingColumns).toEqual([]);
    expect(result.missingEnums).toEqual([]);
    expect(result.missingEnumValues).toEqual([]);
    expect(result.missingIndexes).toEqual([]);
    expect(result.journalEntries).toBeGreaterThanOrEqual(9);
  });

  it("detects ungenerated column edits in schema.ts", () => {
    const modifiedPayments = pgTable("payments", {
      id: text("id").primaryKey(),
      resourceId: text("resource_id").notNull(),
      payerAddress: text("payer_address").notNull(),
      recipientAddress: text("recipient_address").notNull(),
      amount: text("amount").notNull(),
      // Ungenerated new column not present in any SQL migration
      settlementTxHash: text("settlement_tx_hash"),
    });

    const result = verifyMigrationsMatchSchema({
      schemaModule: { ...actualSchema, payments: modifiedPayments },
    });

    expect(result.ok).toBe(false);
    expect(result.missingColumns).toContainEqual({
      table: "payments",
      column: "settlement_tx_hash",
    });
  });

  it("detects ungenerated table, enum value, and index edits in schema.ts", () => {
    const extraEnum = pgEnum("onchain_status_enum", [
      "none",
      "pending",
      "registered",
      "failed",
      "archived_ungenerated",
    ]);
    const extraTable = pgTable(
      "audit_logs_ungenerated",
      {
        id: text("id").primaryKey(),
      },
      (t) => ({
        idx: index("idx_audit_logs_ungenerated").on(t.id),
      }),
    );

    const result = verifyMigrationsMatchSchema({
      schemaModule: {
        ...actualSchema,
        onchainStatusEnum: extraEnum,
        auditLogs: extraTable,
      },
    });

    expect(result.ok).toBe(false);
    expect(result.missingTables).toContain("audit_logs_ungenerated");
    expect(result.missingEnumValues).toContainEqual({
      enumName: "onchain_status_enum",
      value: "archived_ungenerated",
    });
  });
});

describe("verifyDatabaseSchema — runtime schema-drift detection (#366)", () => {
  it("reports aligned when all tables, columns, enums, and migrations exist", async () => {
    const { columnRows, enumRows, migrationRows, entries } = buildAlignedRows();
    const execute = makeMockExecutor(columnRows, enumRows, migrationRows);

    const result = await verifyDatabaseSchema({ execute });

    expect(result.aligned).toBe(true);
    expect(result.reason).toBeUndefined();
    expect(result.pendingMigrations).toEqual([]);
    expect(result.expectedMigrationCount).toBe(entries.length);
    expect(result.appliedMigrationCount).toBe(entries.length);
  });

  it("reports schema_drift when a required migration has not been applied", async () => {
    const { columnRows, enumRows, migrationRows, entries } = buildAlignedRows();
    const latestTag = entries[entries.length - 1].tag;
    // Simulate deploying code ahead of the latest migration
    const execute = makeMockExecutor(columnRows, enumRows, migrationRows.slice(0, -1));

    const result = await verifyDatabaseSchema({ execute });

    expect(result.aligned).toBe(false);
    expect(result.reason).toBe("schema_drift");
    expect(result.pendingMigrations).toContain(latestTag);
    expect(result.error).toContain("schema drift");
  });

  it("reports schema_drift when a required column or enum value is missing", async () => {
    const { columnRows, enumRows, migrationRows } = buildAlignedRows();
    const withoutTagsCol = columnRows.filter(
      (r) => !(r.table_name === "resources" && r.column_name === "tags"),
    );
    const withoutSkippedEnum = enumRows.filter(
      (r) => !(r.enum_name === "verification_status" && r.enum_value === "skipped"),
    );

    const execute = makeMockExecutor(withoutTagsCol, withoutSkippedEnum, migrationRows);

    const result = await verifyDatabaseSchema({ execute });

    expect(result.aligned).toBe(false);
    expect(result.reason).toBe("schema_drift");
    expect(result.missingColumns).toContainEqual({ table: "resources", column: "tags" });
    expect(result.missingEnumValues).toContainEqual({
      enumName: "verification_status",
      value: "skipped",
    });
  });

  it("reports schema_drift when drizzle.__drizzle_migrations table does not exist", async () => {
    const { columnRows, enumRows, entries } = buildAlignedRows();
    const execute = makeMockExecutor(
      columnRows,
      enumRows,
      new Error('relation "drizzle.__drizzle_migrations" does not exist'),
    );

    const result = await verifyDatabaseSchema({ execute });

    expect(result.aligned).toBe(false);
    expect(result.reason).toBe("schema_drift");
    expect(result.pendingMigrations).toHaveLength(entries.length);
  });
});

describe("GET /ready and /health/ready — schema_drift reporting (#366)", () => {
  function createHealthApp() {
    const app = express();
    app.use(healthRouter);
    return app;
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns 200 ok on /ready when database, schema, and sorobanRpc are aligned", async () => {
    mockProbes.probeDatabase.mockResolvedValue({ status: "ok", latencyMs: 2 });
    mockProbes.probeSchema.mockResolvedValue({ status: "ok", latencyMs: 4 });
    mockProbes.probeSorobanRpc.mockResolvedValue({ status: "ok", latencyMs: 10 });

    const res = await request(createHealthApp()).get("/ready");

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
    expect(res.body.reason).toBeUndefined();
    expect(res.body.checks.schema.status).toBe("ok");
  });

  it("returns 503 degraded with reason=schema_drift on /ready and /health/ready when migration is pending", async () => {
    mockProbes.probeDatabase.mockResolvedValue({ status: "ok", latencyMs: 2 });
    mockProbes.probeSchema.mockResolvedValue({
      status: "error",
      reason: "schema_drift",
      latencyMs: 5,
      error: "Database schema drift detected (pending migrations: 0009_onchain_tx_hash)",
      details: {
        pendingMigrations: ["0009_onchain_tx_hash"],
      },
    });
    mockProbes.probeSorobanRpc.mockResolvedValue({ status: "ok", latencyMs: 10 });

    const app = createHealthApp();
    for (const path of ["/ready", "/health/ready"]) {
      const res = await request(app).get(path);
      expect(res.status).toBe(503);
      expect(res.body.status).toBe("degraded");
      expect(res.body.reason).toBe("schema_drift");
      expect(res.body.checks.schema.reason).toBe("schema_drift");
      expect(res.body.checks.schema.details.pendingMigrations).toEqual(["0009_onchain_tx_hash"]);
    }
  });
});
