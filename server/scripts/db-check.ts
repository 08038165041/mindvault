/**
 * Offline Drizzle schema & migration consistency check (#366).
 *
 * Run via: pnpm --filter @mindvault/server db:check
 *
 * Exit codes:
 *   0 — Drizzle schema.ts matches SQL migrations and journal metadata
 *   1 — Schema drift or ungenerated schema edits detected
 */
import { verifyMigrationsMatchSchema } from "../src/db/schemaCheck.js";

const result = verifyMigrationsMatchSchema();

if (result.ok) {
  process.stdout.write(
    `OK: server/src/db/schema.ts matches all ${result.journalEntries} Drizzle SQL migrations.\n`,
  );
  process.exit(0);
}

process.stderr.write("ERROR: Drizzle schema/migration drift detected:\n");
for (const error of result.errors) {
  process.stderr.write(`  - ${error}\n`);
}
process.stderr.write(
  "\nRun `pnpm --filter @mindvault/server db:generate` (or add a journaled SQL migration) before deploying.\n",
);
process.exit(1);
