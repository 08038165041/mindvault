import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { evaluateCoverage, formatCoverageMarkdown, main } from "./coverage-summary.mjs";

const SAMPLE_SUMMARY = {
  total: {
    lines: { total: 100, covered: 82, skipped: 0, pct: 82 },
    statements: { total: 120, covered: 96, skipped: 0, pct: 80 },
    functions: { total: 40, covered: 30, skipped: 0, pct: 75 },
    branches: { total: 50, covered: 35, skipped: 0, pct: 70 },
  },
};

describe("coverage-summary script (#454)", () => {
  it("evaluates thresholds and renders Markdown summary", () => {
    const evalOk = evaluateCoverage(SAMPLE_SUMMARY, {
      lines: 75,
      statements: 75,
      functions: 70,
      branches: 65,
    });
    assert.equal(evalOk.ok, true);
    assert.deepEqual(evalOk.failures, []);

    const md = formatCoverageMarkdown("@mindvault/registry-client", evalOk);
    assert.match(md, /### Coverage Summary: `@mindvault\/registry-client`/);
    assert.match(md, /\| lines \| 82 \| 100 \| 82\.00% \| 75% \| PASS \|/);
  });

  it("flags threshold drops and exits non-zero from CLI", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mv-cov-"));
    try {
      const jsonPath = path.join(dir, "coverage-summary.json");
      const summaryOut = path.join(dir, "step-summary.md");
      writeFileSync(jsonPath, JSON.stringify(SAMPLE_SUMMARY), "utf8");

      const passCode = main([
        "--package",
        "@mindvault/server",
        "--file",
        jsonPath,
        "--summary-file",
        summaryOut,
        "--min-lines",
        "80",
      ]);
      assert.equal(passCode, 0);
      assert.match(readFileSync(summaryOut, "utf8"), /@mindvault\/server/);

      const failCode = main([
        "--package",
        "@mindvault/server",
        "--file",
        jsonPath,
        "--summary-file",
        summaryOut,
        "--min-branches",
        "90",
      ]);
      assert.equal(failCode, 1);
      assert.match(readFileSync(summaryOut, "utf8"), /\| branches \| .* \| FAIL \|/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
