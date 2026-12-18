#!/usr/bin/env node
/**
 * Render a Vitest `coverage-summary.json` report to Markdown (and append it to
 * `$GITHUB_STEP_SUMMARY` when running in GitHub Actions) while enforcing minimum
 * coverage thresholds.
 *
 * Usage:
 *   node scripts/coverage-summary.mjs --package @mindvault/server --file server/coverage/coverage-summary.json
 *     [--min-lines 25] [--min-statements 25] [--min-functions 20] [--min-branches 15]
 */

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const METRICS = ["lines", "statements", "functions", "branches"];

export function parseArgs(argv) {
  const opts = {
    packageName: "workspace",
    filePath: undefined,
    summaryFile: process.env.GITHUB_STEP_SUMMARY,
    thresholds: {
      lines: 0,
      statements: 0,
      functions: 0,
      branches: 0,
    },
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--package" && i + 1 < argv.length) {
      opts.packageName = argv[++i];
    } else if (arg === "--file" && i + 1 < argv.length) {
      opts.filePath = argv[++i];
    } else if (arg === "--summary-file" && i + 1 < argv.length) {
      opts.summaryFile = argv[++i];
    } else if (arg === "--min-lines" && i + 1 < argv.length) {
      opts.thresholds.lines = Number(argv[++i]);
    } else if (arg === "--min-statements" && i + 1 < argv.length) {
      opts.thresholds.statements = Number(argv[++i]);
    } else if (arg === "--min-functions" && i + 1 < argv.length) {
      opts.thresholds.functions = Number(argv[++i]);
    } else if (arg === "--min-branches" && i + 1 < argv.length) {
      opts.thresholds.branches = Number(argv[++i]);
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }

  if (!opts.filePath) {
    throw new Error("Missing required --file <path/to/coverage-summary.json> argument.");
  }
  return opts;
}

export function evaluateCoverage(summaryJson, thresholds = {}) {
  const total = summaryJson?.total;
  if (!total || typeof total !== "object") {
    throw new Error("Invalid coverage-summary.json: missing `total` section.");
  }

  const rows = [];
  const failures = [];

  for (const metric of METRICS) {
    const entry = total[metric];
    if (!entry || typeof entry.pct !== "number") {
      throw new Error(`Invalid coverage-summary.json: missing metric "${metric}".`);
    }
    const min = Number(thresholds[metric] ?? 0);
    const passed = entry.pct >= min;
    if (!passed) {
      failures.push(`${metric}: ${entry.pct.toFixed(2)}% < ${min}%`);
    }
    rows.push({
      metric,
      covered: Number(entry.covered ?? 0),
      total: Number(entry.total ?? 0),
      pct: entry.pct,
      min,
      passed,
    });
  }

  return {
    ok: failures.length === 0,
    rows,
    failures,
  };
}

export function formatCoverageMarkdown(packageName, evaluation) {
  const lines = [
    `### Coverage Summary: \`${packageName}\``,
    "",
    "| Metric | Covered | Total | Coverage | Threshold | Status |",
    "| --- | ---: | ---: | ---: | ---: | :---: |",
  ];

  for (const row of evaluation.rows) {
    const status = row.passed ? "PASS" : "FAIL";
    const thresholdText = row.min > 0 ? `${row.min}%` : "—";
    lines.push(
      `| ${row.metric} | ${row.covered} | ${row.total} | ${row.pct.toFixed(2)}% | ${thresholdText} | ${status} |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

export function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  const resolvedPath = path.resolve(opts.filePath);
  if (!existsSync(resolvedPath)) {
    console.error(`Coverage summary file not found: ${resolvedPath}`);
    return 1;
  }

  const summary = JSON.parse(readFileSync(resolvedPath, "utf8"));
  const evaluation = evaluateCoverage(summary, opts.thresholds);
  const markdown = formatCoverageMarkdown(opts.packageName, evaluation);

  process.stdout.write(markdown);
  if (opts.summaryFile) {
    appendFileSync(opts.summaryFile, `${markdown}\n`, "utf8");
  }

  if (!evaluation.ok) {
    console.error(
      `Coverage threshold drop detected for ${opts.packageName}: ${evaluation.failures.join(", ")}`,
    );
    return 1;
  }

  return 0;
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  try {
    process.exit(main());
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
