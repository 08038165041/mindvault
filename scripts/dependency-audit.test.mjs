import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  evaluateCargoAudit,
  evaluateNpmAudit,
  findUnallowlistedPackageJsonIgnores,
  formatMarkdownSummary,
  loadAllowlist,
  main,
} from "./dependency-audit.mjs";

function withTempDir(fn) {
  const dir = mkdtempSync(path.join(tmpdir(), "mindvault-audit-test-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("dependency-audit script (#458)", () => {
  it("separates active and expired allowlist entries", () => {
    withTempDir((dir) => {
      const allowlistPath = path.join(dir, "allowlist.json");
      writeFileSync(
        allowlistPath,
        JSON.stringify({
          entries: [
            {
              id: "GHSA-1111-2222-3333",
              ecosystem: "npm",
              package: "foo",
              severity: "high",
              expiresAt: "2026-12-31",
              justification: "Non-exploitable in browser bundle.",
            },
            {
              id: "RUSTSEC-2025-0001",
              ecosystem: "cargo",
              package: "bar",
              severity: "high",
              expiresAt: "2026-01-15",
              justification: "Waiting for upstream release.",
            },
          ],
        }),
      );

      const { active, expired } = loadAllowlist(allowlistPath, new Date("2026-06-01T12:00:00Z"));
      assert.equal(active.length, 1);
      assert.equal(active[0].id, "GHSA-1111-2222-3333");
      assert.equal(expired.length, 1);
      assert.equal(expired[0].id, "RUSTSEC-2025-0001");
    });
  });

  it("blocks high/critical npm advisories unless actively allowlisted", () => {
    const report = JSON.stringify({
      advisories: {
        101: {
          id: 101,
          github_advisory_id: "GHSA-aaaa-bbbb-cccc",
          cves: ["CVE-2026-9999"],
          module_name: "lodash",
          vulnerable_versions: "<4.17.21",
          severity: "high",
          title: "Prototype Pollution",
          url: "https://github.com/advisories/GHSA-aaaa-bbbb-cccc",
        },
        102: {
          id: 102,
          github_advisory_id: "GHSA-dddd-eeee-ffff",
          cves: [],
          module_name: "debug",
          vulnerable_versions: "<4.0.0",
          severity: "moderate",
          title: "ReDoS",
          url: "https://github.com/advisories/GHSA-dddd-eeee-ffff",
        },
      },
    });

    const unallowlisted = evaluateNpmAudit(report, []);
    assert.equal(unallowlisted.length, 2);
    assert.equal(unallowlisted[0].blocking, true);
    assert.equal(unallowlisted[1].blocking, false);

    const allowlisted = evaluateNpmAudit(report, [
      {
        id: "GHSA-aaaa-bbbb-cccc",
        ecosystem: "npm",
        package: "lodash",
        severity: "high",
        expiresAt: "2027-01-01",
        justification: "Code path unreachable.",
      },
    ]);
    assert.equal(allowlisted[0].blocking, false);
    assert.equal(allowlisted[0].allowlisted, true);
  });

  it("throws on pnpm audit registry errors instead of silently passing", () => {
    const errorReport = JSON.stringify({
      error: {
        code: "ERR_PNPM_AUDIT_BAD_RESPONSE",
        summary: "Registry returned 503",
      },
    });

    assert.throws(() => evaluateNpmAudit(errorReport, []), /Registry returned 503/);
  });

  it("evaluates cargo audit vulnerabilities and warnings", () => {
    const cargoReport = JSON.stringify({
      vulnerabilities: {
        found: true,
        count: 1,
        list: [
          {
            advisory: {
              id: "RUSTSEC-2026-0042",
              package: "time",
              title: "Stack overflow on parse",
              url: "https://rustsec.org/advisories/RUSTSEC-2026-0042",
            },
            package: {
              name: "time",
              version: "0.3.30",
            },
          },
        ],
      },
      warnings: {
        unmaintained: [
          {
            advisory: { id: "RUSTSEC-2020-0071", package: "time", title: "Old advisory" },
            package: { name: "time", version: "0.1.45" },
          },
        ],
      },
    });

    const unallowlisted = evaluateCargoAudit(cargoReport, []);
    assert.equal(unallowlisted.findings.length, 1);
    assert.equal(unallowlisted.findings[0].blocking, true);
    assert.equal(unallowlisted.warnings.length, 1);

    const allowlisted = evaluateCargoAudit(cargoReport, [
      {
        id: "RUSTSEC-2026-0042",
        ecosystem: "cargo",
        package: "time",
        severity: "high",
        expiresAt: "2027-02-01",
        justification: "Test-only transitive dependency.",
      },
    ]);
    assert.equal(allowlisted.findings[0].blocking, false);
    assert.equal(allowlisted.findings[0].allowlisted, true);
  });

  it("fails CLI execution when allowlist entries expire and emits PR annotations", () => {
    withTempDir((dir) => {
      const allowlistPath = path.join(dir, "allowlist.json");
      const npmReportPath = path.join(dir, "npm.json");
      const cargoReportPath = path.join(dir, "cargo.json");

      writeFileSync(
        allowlistPath,
        JSON.stringify({
          entries: [
            {
              id: "GHSA-expired-1234",
              ecosystem: "npm",
              package: "pkg-a",
              severity: "high",
              expiresAt: "2026-01-01",
              justification: "Old exception",
            },
          ],
        }),
      );
      writeFileSync(npmReportPath, JSON.stringify({ advisories: {} }));
      writeFileSync(
        cargoReportPath,
        JSON.stringify({ vulnerabilities: { found: false, count: 0, list: [] }, warnings: {} }),
      );

      const logs = [];
      const errors = [];
      const exitCode = main(
        [
          "--ecosystem",
          "all",
          "--allowlist",
          allowlistPath,
          "--npm-report",
          npmReportPath,
          "--cargo-report",
          cargoReportPath,
          "--now",
          "2026-06-01T00:00:00Z",
        ],
        {
          log: (msg) => logs.push(msg),
          error: (msg) => errors.push(msg),
        },
      );

      assert.equal(exitCode, 1);
      assert.ok(logs.some((line) => line.startsWith("::error file=.github/audit-allowlist.json")));
      assert.ok(logs.some((line) => line.includes("Expired Allowlist Entries")));
      assert.equal(errors.length, 1);
    });
  });

  it("detects unallowlisted package.json pnpm.auditConfig ignores", () => {
    withTempDir((dir) => {
      const pkgPath = path.join(dir, "package.json");
      writeFileSync(
        pkgPath,
        JSON.stringify({
          pnpm: {
            auditConfig: {
              ignoreCves: ["CVE-2026-14257"],
              ignoreGhsas: ["GHSA-mh99-v99m-4gvg"],
            },
          },
        }),
      );

      const unallowlisted = findUnallowlistedPackageJsonIgnores(pkgPath, []);
      assert.deepEqual(unallowlisted, ["CVE-2026-14257", "GHSA-mh99-v99m-4gvg"]);
    });
  });

  it("formats markdown summary tables cleanly", () => {
    const md = formatMarkdownSummary({
      ecosystemsChecked: ["npm", "cargo"],
      findings: [
        {
          ecosystem: "npm",
          package: "foo",
          version: "1.0.0",
          id: "GHSA-1234-5678-9012",
          severity: "critical",
          title: "Remote Code Execution",
          url: "https://github.com/advisories/GHSA-1234-5678-9012",
          allowlisted: false,
          allowlistEntry: null,
          blocking: true,
        },
      ],
      warnings: [],
      expiredAllowlist: [],
      activeAllowlist: [],
      unallowlistedPkgIgnores: [],
    });

    assert.match(md, /### Dependency Security Audit/);
    assert.match(md, /FAIL \(unallowlisted\)/);
    assert.match(md, /GHSA-1234-5678-9012/);
  });
});
