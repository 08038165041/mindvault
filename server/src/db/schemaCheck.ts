import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { is, sql, type SQL } from "drizzle-orm";
import { getTableConfig, isPgEnum, PgTable } from "drizzle-orm/pg-core";
import * as defaultSchema from "./schema.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_DRIZZLE_DIR = join(__dirname, "..", "..", "drizzle");

export interface ExpectedSchemaSpec {
  tables: Record<string, { columns: string[]; indexes: string[] }>;
  enums: Record<string, string[]>;
}

export interface JournalEntry {
  idx: number;
  version: string;
  when: number;
  tag: string;
  breakpoints: boolean;
}

export interface MigrationRecord {
  idx: number;
  tag: string;
  when: number;
  hash: string;
  sqlPath: string;
  sqlContent: string;
}

export interface SchemaDriftResult {
  aligned: boolean;
  reason?: "schema_drift" | "db_unreachable";
  missingTables: string[];
  missingColumns: Array<{ table: string; column: string }>;
  missingEnums: string[];
  missingEnumValues: Array<{ enumName: string; value: string }>;
  pendingMigrations: string[];
  expectedMigrationCount: number;
  appliedMigrationCount: number;
  error?: string;
}

export interface MigrationCheckResult {
  ok: boolean;
  journalEntries: number;
  errors: string[];
  missingTables: string[];
  missingColumns: Array<{ table: string; column: string }>;
  missingEnums: string[];
  missingEnumValues: Array<{ enumName: string; value: string }>;
  missingIndexes: Array<{ table: string; index: string }>;
}

export type QueryExecutor = (query: SQL) => Promise<Array<Record<string, unknown>>>;

/**
 * Dynamically introspect a Drizzle pg-core schema module (`server/src/db/schema.ts`)
 * so drift checks always stay aligned with the TypeScript schema source of truth.
 */
export function extractExpectedSchema(
  schemaModule: Record<string, unknown> = defaultSchema,
): ExpectedSchemaSpec {
  const tables: Record<string, { columns: string[]; indexes: string[] }> = {};
  const enums: Record<string, string[]> = {};

  for (const value of Object.values(schemaModule)) {
    if (isPgEnum(value)) {
      enums[value.enumName] = [...value.enumValues];
      continue;
    }

    if (is(value, PgTable)) {
      const cfg = getTableConfig(value);
      tables[cfg.name] = {
        columns: cfg.columns.map((c) => c.name),
        indexes: cfg.indexes
          .map((idx) => idx.config.name)
          .filter((name): name is string => typeof name === "string" && name.length > 0),
      };
    }
  }

  return { tables, enums };
}

/**
 * Load Drizzle migration journal entries and compute the SHA-256 hash of each
 * SQL file (matching drizzle-orm's PostgreSQL migrator hash computation).
 */
export function loadMigrationJournal(drizzleDir: string = DEFAULT_DRIZZLE_DIR): {
  entries: MigrationRecord[];
  errors: string[];
} {
  const errors: string[] = [];
  const journalPath = join(drizzleDir, "meta", "_journal.json");

  if (!existsSync(journalPath)) {
    return {
      entries: [],
      errors: [`Missing Drizzle migration journal at ${journalPath}`],
    };
  }

  let parsed: { entries?: JournalEntry[] };
  try {
    parsed = JSON.parse(readFileSync(journalPath, "utf8")) as { entries?: JournalEntry[] };
  } catch (err) {
    return {
      entries: [],
      errors: [
        `Failed to parse Drizzle migration journal: ${err instanceof Error ? err.message : String(err)}`,
      ],
    };
  }

  const rawEntries = Array.isArray(parsed.entries) ? parsed.entries : [];
  const entries: MigrationRecord[] = [];
  const seenTags = new Set<string>();

  for (let i = 0; i < rawEntries.length; i++) {
    const entry = rawEntries[i];
    if (entry.idx !== i) {
      errors.push(`Non-sequential journal idx at position ${i}: expected ${i}, got ${entry.idx}`);
    }
    if (seenTags.has(entry.tag)) {
      errors.push(`Duplicate migration tag in journal: ${entry.tag}`);
    }
    seenTags.add(entry.tag);

    const sqlPath = join(drizzleDir, `${entry.tag}.sql`);
    if (!existsSync(sqlPath)) {
      errors.push(`Journal entry "${entry.tag}" is missing SQL file ${entry.tag}.sql`);
      continue;
    }

    const sqlContent = readFileSync(sqlPath, "utf8");
    const hash = createHash("sha256").update(sqlContent).digest("hex");

    entries.push({
      idx: entry.idx,
      tag: entry.tag,
      when: entry.when,
      hash,
      sqlPath,
      sqlContent,
    });
  }

  return { entries, errors };
}

function unquoteIdent(raw: string): string {
  const trimmed = raw.trim();
  const parts = trimmed.split(".");
  const last = parts[parts.length - 1] ?? trimmed;
  return last.replace(/^"+|"+$/g, "");
}

/**
 * Parse cumulative PostgreSQL DDL statements from ordered Drizzle SQL migrations
 * to build the effective schema (tables, columns, enums, indexes).
 */
export function parseSqlMigrations(sqlFiles: string[]): ExpectedSchemaSpec {
  const tableColumns = new Map<string, Set<string>>();
  const tableIndexes = new Map<string, Set<string>>();
  const enums = new Map<string, Set<string>>();

  for (const content of sqlFiles) {
    // Strip single-line SQL comments (including Drizzle's `--> statement-breakpoint`)
    const cleaned = content
      .replace(/-->\s*statement-breakpoint/gi, ";")
      .replace(/--[^\n]*/g, "");

    const statements = cleaned
      .split(";")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

    for (const stmt of statements) {
      // CREATE TYPE ["public".]"enum_name" AS ENUM ('a', 'b', ...)
      const createEnumMatch =
        /^CREATE\s+TYPE\s+((?:"[^"]+"\.)?"?[\w]+"?)\s+AS\s+ENUM\s*\(([\s\S]+)\)$/i.exec(stmt);
      if (createEnumMatch) {
        const enumName = unquoteIdent(createEnumMatch[1]);
        const valuesBody = createEnumMatch[2];
        const values = new Set<string>();
        const valRegex = /'((?:[^']|'')*)'/g;
        let m: RegExpExecArray | null;
        while ((m = valRegex.exec(valuesBody)) !== null) {
          values.add(m[1].replace(/''/g, "'"));
        }
        enums.set(enumName, values);
        continue;
      }

      // ALTER TYPE ["public".]"enum_name" ADD VALUE [IF NOT EXISTS] 'val'
      const alterEnumMatch =
        /^ALTER\s+TYPE\s+((?:"[^"]+"\.)?"?[\w]+"?)\s+ADD\s+VALUE\s+(?:IF\s+NOT\s+EXISTS\s+)?'((?:[^']|'')*)'/i.exec(
          stmt,
        );
      if (alterEnumMatch) {
        const enumName = unquoteIdent(alterEnumMatch[1]);
        const val = alterEnumMatch[2].replace(/''/g, "'");
        const set = enums.get(enumName) ?? new Set<string>();
        set.add(val);
        enums.set(enumName, set);
        continue;
      }

      // CREATE TABLE [IF NOT EXISTS] ["public".]"table_name" ( ... )
      const createTableMatch =
        /^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?((?:"[^"]+"\.)?"?[\w]+"?)\s*\(([\s\S]+)\)$/i.exec(
          stmt,
        );
      if (createTableMatch) {
        const tableName = unquoteIdent(createTableMatch[1]);
        const body = createTableMatch[2];
        const cols = tableColumns.get(tableName) ?? new Set<string>();
        for (const rawLine of body.split("\n")) {
          const line = rawLine.trim().replace(/,$/, "");
          if (!line) continue;
          if (/^(CONSTRAINT|PRIMARY\s+KEY|FOREIGN\s+KEY|UNIQUE|CHECK)\b/i.test(line)) continue;
          const colMatch = /^"?([\w]+)"?\s+/.exec(line);
          if (colMatch) {
            cols.add(colMatch[1]);
          }
        }
        tableColumns.set(tableName, cols);
        if (!tableIndexes.has(tableName)) tableIndexes.set(tableName, new Set<string>());
        continue;
      }

      // ALTER TABLE [ONLY] ["public".]"table_name" ADD [COLUMN] [IF NOT EXISTS] "col_name" ...
      const addColMatch =
        /^ALTER\s+TABLE\s+(?:ONLY\s+)?((?:"[^"]+"\.)?"?[\w]+"?)\s+ADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?"?([\w]+)"?\s+/i.exec(
          stmt,
        );
      if (addColMatch) {
        const keyword = addColMatch[2].toUpperCase();
        if (keyword !== "CONSTRAINT" && keyword !== "PRIMARY" && keyword !== "FOREIGN" && keyword !== "UNIQUE" && keyword !== "CHECK") {
          const tableName = unquoteIdent(addColMatch[1]);
          const cols = tableColumns.get(tableName) ?? new Set<string>();
          cols.add(addColMatch[2]);
          tableColumns.set(tableName, cols);
        }
        continue;
      }

      // ALTER TABLE ["public".]"table_name" DROP [COLUMN] [IF EXISTS] "col_name"
      const dropColMatch =
        /^ALTER\s+TABLE\s+(?:ONLY\s+)?((?:"[^"]+"\.)?"?[\w]+"?)\s+DROP\s+(?:COLUMN\s+)?(?:IF\s+EXISTS\s+)?"?([\w]+)"?/i.exec(
          stmt,
        );
      if (dropColMatch) {
        const tableName = unquoteIdent(dropColMatch[1]);
        tableColumns.get(tableName)?.delete(dropColMatch[2]);
        continue;
      }

      // CREATE [UNIQUE] INDEX [CONCURRENTLY] [IF NOT EXISTS] "idx_name" ON ["public".]"table_name" ...
      const createIdxMatch =
        /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?"?([\w]+)"?\s+ON\s+((?:"[^"]+"\.)?"?[\w]+"?)/i.exec(
          stmt,
        );
      if (createIdxMatch) {
        const idxName = createIdxMatch[1];
        const tableName = unquoteIdent(createIdxMatch[2]);
        const idxs = tableIndexes.get(tableName) ?? new Set<string>();
        idxs.add(idxName);
        tableIndexes.set(tableName, idxs);
      }
    }
  }

  const tablesObj: ExpectedSchemaSpec["tables"] = {};
  for (const [name, cols] of tableColumns.entries()) {
    tablesObj[name] = {
      columns: [...cols],
      indexes: [...(tableIndexes.get(name) ?? [])],
    };
  }

  const enumsObj: ExpectedSchemaSpec["enums"] = {};
  for (const [name, vals] of enums.entries()) {
    enumsObj[name] = [...vals];
  }

  return { tables: tablesObj, enums: enumsObj };
}

/**
 * Offline migration/schema verifier used by `pnpm --filter @mindvault/server db:check`.
 * Verifies that:
 *  1. `drizzle/meta/_journal.json` is well-formed and every entry has a SQL migration file.
 *  2. Every snapshot JSON file in `drizzle/meta/` parses cleanly and references valid schema objects.
 *  3. All tables, columns, enums, enum values, and indexes in `server/src/db/schema.ts`
 *     are covered by journaled SQL migrations (detecting ungenerated schema edits).
 */
export function verifyMigrationsMatchSchema(options?: {
  drizzleDir?: string;
  schemaModule?: Record<string, unknown>;
}): MigrationCheckResult {
  const drizzleDir = options?.drizzleDir ?? DEFAULT_DRIZZLE_DIR;
  const expected = extractExpectedSchema(options?.schemaModule ?? defaultSchema);
  const { entries, errors } = loadMigrationJournal(drizzleDir);

  // Validate any Drizzle snapshot JSON files present in meta/
  const metaDir = join(drizzleDir, "meta");
  if (existsSync(metaDir)) {
    const snapshotFiles = readdirSync(metaDir)
      .filter((f) => f.endsWith("_snapshot.json"))
      .sort();
    for (const file of snapshotFiles) {
      const snapPath = join(metaDir, file);
      try {
        const snap = JSON.parse(readFileSync(snapPath, "utf8")) as {
          dialect?: string;
          tables?: Record<string, unknown>;
        };
        if (snap.dialect !== "postgresql" || !snap.tables || typeof snap.tables !== "object") {
          errors.push(`Invalid Drizzle snapshot structure in meta/${file}`);
        }
      } catch (err) {
        errors.push(
          `Corrupt Drizzle snapshot meta/${file}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  const migrated = parseSqlMigrations(entries.map((e) => e.sqlContent));

  const missingTables: string[] = [];
  const missingColumns: Array<{ table: string; column: string }> = [];
  const missingEnums: string[] = [];
  const missingEnumValues: Array<{ enumName: string; value: string }> = [];
  const missingIndexes: Array<{ table: string; index: string }> = [];

  for (const [tableName, tableSpec] of Object.entries(expected.tables)) {
    const migTable = migrated.tables[tableName];
    if (!migTable) {
      missingTables.push(tableName);
      errors.push(`Table "${tableName}" defined in schema.ts is missing from SQL migrations`);
      continue;
    }

    const migCols = new Set(migTable.columns);
    for (const col of tableSpec.columns) {
      if (!migCols.has(col)) {
        missingColumns.push({ table: tableName, column: col });
        errors.push(
          `Column "${tableName}.${col}" defined in schema.ts is missing from SQL migrations`,
        );
      }
    }

    const migIdxs = new Set(migTable.indexes);
    for (const idx of tableSpec.indexes) {
      if (!migIdxs.has(idx)) {
        missingIndexes.push({ table: tableName, index: idx });
        errors.push(
          `Index "${idx}" on "${tableName}" defined in schema.ts is missing from SQL migrations`,
        );
      }
    }
  }

  for (const [enumName, values] of Object.entries(expected.enums)) {
    const migEnum = migrated.enums[enumName];
    if (!migEnum) {
      missingEnums.push(enumName);
      errors.push(`Enum "${enumName}" defined in schema.ts is missing from SQL migrations`);
      continue;
    }
    const migVals = new Set(migEnum);
    for (const val of values) {
      if (!migVals.has(val)) {
        missingEnumValues.push({ enumName, value: val });
        errors.push(
          `Enum value "${enumName}.${val}" defined in schema.ts is missing from SQL migrations`,
        );
      }
    }
  }

  return {
    ok: errors.length === 0,
    journalEntries: entries.length,
    errors,
    missingTables,
    missingColumns,
    missingEnums,
    missingEnumValues,
    missingIndexes,
  };
}

function normalizeRows(raw: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(raw)) return raw as Array<Record<string, unknown>>;
  if (raw && typeof raw === "object" && "rows" in raw && Array.isArray((raw as any).rows)) {
    return (raw as any).rows as Array<Record<string, unknown>>;
  }
  return [];
}

/**
 * Runtime database schema & migration verification against live PostgreSQL.
 * Verifies required tables, columns, enum types/values, and applied Drizzle
 * migrations (`drizzle.__drizzle_migrations`).
 */
export async function verifyDatabaseSchema(options?: {
  execute?: QueryExecutor;
  drizzleDir?: string;
  schemaModule?: Record<string, unknown>;
}): Promise<SchemaDriftResult> {
  const expected = extractExpectedSchema(options?.schemaModule ?? defaultSchema);
  const { entries: journalEntries } = loadMigrationJournal(
    options?.drizzleDir ?? DEFAULT_DRIZZLE_DIR,
  );

  let execute = options?.execute;
  if (!execute) {
    const { db } = await import("./client.js");
    execute = async (query: SQL) => normalizeRows(await db.execute(query));
  }

  try {
    // 1. Inspect existing tables & columns in public schema
    const colRows = await execute(sql`
      SELECT table_name, column_name
      FROM information_schema.columns
      WHERE table_schema = 'public'
    `);

    const liveTables = new Map<string, Set<string>>();
    for (const row of colRows) {
      const table = String(row.table_name ?? "");
      const column = String(row.column_name ?? "");
      if (!table || !column) continue;
      const set = liveTables.get(table) ?? new Set<string>();
      set.add(column);
      liveTables.set(table, set);
    }

    // 2. Inspect existing enums & enum values in public schema
    const enumRows = await execute(sql`
      SELECT t.typname AS enum_name, e.enumlabel AS enum_value
      FROM pg_type t
      JOIN pg_enum e ON t.oid = e.enumtypid
      JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname = 'public'
    `);

    const liveEnums = new Map<string, Set<string>>();
    for (const row of enumRows) {
      const enumName = String(row.enum_name ?? "");
      const enumValue = String(row.enum_value ?? "");
      if (!enumName) continue;
      const set = liveEnums.get(enumName) ?? new Set<string>();
      set.add(enumValue);
      liveEnums.set(enumName, set);
    }

    // 3. Inspect applied Drizzle migrations (if drizzle.__drizzle_migrations exists)
    let appliedHashes = new Set<string>();
    let appliedTimestamps = new Set<number>();
    let migrationTableFound = true;
    try {
      const migRows = await execute(sql`
        SELECT hash, created_at
        FROM "drizzle"."__drizzle_migrations"
      `);
      for (const row of migRows) {
        if (typeof row.hash === "string") appliedHashes.add(row.hash);
        if (row.created_at !== undefined && row.created_at !== null) {
          const ts = Number(row.created_at);
          if (Number.isFinite(ts)) appliedTimestamps.add(ts);
        }
      }
    } catch {
      migrationTableFound = false;
    }

    const missingTables: string[] = [];
    const missingColumns: Array<{ table: string; column: string }> = [];
    const missingEnums: string[] = [];
    const missingEnumValues: Array<{ enumName: string; value: string }> = [];

    for (const [tableName, spec] of Object.entries(expected.tables)) {
      const cols = liveTables.get(tableName);
      if (!cols) {
        missingTables.push(tableName);
        continue;
      }
      for (const col of spec.columns) {
        if (!cols.has(col)) {
          missingColumns.push({ table: tableName, column: col });
        }
      }
    }

    for (const [enumName, values] of Object.entries(expected.enums)) {
      const liveVals = liveEnums.get(enumName);
      if (!liveVals) {
        missingEnums.push(enumName);
        continue;
      }
      for (const val of values) {
        if (!liveVals.has(val)) {
          missingEnumValues.push({ enumName, value: val });
        }
      }
    }

    const pendingMigrations: string[] = [];
    if (migrationTableFound) {
      for (const entry of journalEntries) {
        const applied = appliedHashes.has(entry.hash) || appliedTimestamps.has(entry.when);
        if (!applied) {
          pendingMigrations.push(entry.tag);
        }
      }
    } else if (journalEntries.length > 0) {
      // Migration metadata table is absent — mark all journal entries as pending
      // so deployments running ahead of `drizzle-kit migrate` surface clearly.
      pendingMigrations.push(...journalEntries.map((e) => e.tag));
    }

    const aligned =
      missingTables.length === 0 &&
      missingColumns.length === 0 &&
      missingEnums.length === 0 &&
      missingEnumValues.length === 0 &&
      pendingMigrations.length === 0;

    if (aligned) {
      return {
        aligned: true,
        missingTables,
        missingColumns,
        missingEnums,
        missingEnumValues,
        pendingMigrations,
        expectedMigrationCount: journalEntries.length,
        appliedMigrationCount: journalEntries.length,
      };
    }

    const parts: string[] = [];
    if (missingTables.length > 0) parts.push(`missing tables: ${missingTables.join(", ")}`);
    if (missingColumns.length > 0) {
      parts.push(
        `missing columns: ${missingColumns.map((c) => `${c.table}.${c.column}`).join(", ")}`,
      );
    }
    if (missingEnums.length > 0) parts.push(`missing enums: ${missingEnums.join(", ")}`);
    if (missingEnumValues.length > 0) {
      parts.push(
        `missing enum values: ${missingEnumValues.map((e) => `${e.enumName}.${e.value}`).join(", ")}`,
      );
    }
    if (pendingMigrations.length > 0) {
      parts.push(`pending migrations: ${pendingMigrations.join(", ")}`);
    }

    return {
      aligned: false,
      reason: "schema_drift",
      missingTables,
      missingColumns,
      missingEnums,
      missingEnumValues,
      pendingMigrations,
      expectedMigrationCount: journalEntries.length,
      appliedMigrationCount: journalEntries.length - pendingMigrations.length,
      error: `Database schema drift detected (${parts.join("; ")})`,
    };
  } catch (err) {
    return {
      aligned: false,
      reason: "db_unreachable",
      missingTables: [],
      missingColumns: [],
      missingEnums: [],
      missingEnumValues: [],
      pendingMigrations: [],
      expectedMigrationCount: journalEntries.length,
      appliedMigrationCount: 0,
      error: err instanceof Error ? err.message : "Database schema check failed",
    };
  }
}
