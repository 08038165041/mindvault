import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { computeAffectedPackages, main } from "./affected-packages.mjs";

describe("affected-packages script (#454)", () => {
  it("marks only server when server files change", () => {
    const res = computeAffectedPackages(["server/src/index.ts"]);
    assert.deepEqual(res.affected, {
      registry_client: false,
      server: true,
      web: false,
      mcp: false,
      contract: false,
    });
    assert.deepEqual(
      res.matrix.map((m) => m.name),
      ["@mindvault/server"],
    );
  });

  it("propagates registry-client changes to all downstream JS/TS consumers", () => {
    const res = computeAffectedPackages(["packages/registry-client/src/validateNetwork.ts"]);
    assert.deepEqual(res.affected, {
      registry_client: true,
      server: true,
      web: true,
      mcp: true,
      contract: false,
    });
    assert.equal(res.matrix.length, 4);
  });

  it("marks contract when contract files change", () => {
    const res = computeAffectedPackages(["contract/contracts/vault-registry/src/lib.rs"]);
    assert.equal(res.affected.contract, true);
    assert.equal(res.affected.server, false);
  });

  it("writes GitHub outputs and step summary cleanly", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mv-affected-"));
    try {
      const outputFile = path.join(dir, "github-output.txt");
      const summaryFile = path.join(dir, "step-summary.md");
      const code = main([
        "--files",
        "web/src/App.tsx,contract/Cargo.toml",
        "--output-file",
        outputFile,
        "--summary-file",
        summaryFile,
      ]);
      assert.equal(code, 0);
      const outputText = readFileSync(outputFile, "utf8");
      assert.match(outputText, /^web=true$/m);
      assert.match(outputText, /^contract=true$/m);
      assert.match(outputText, /^server=false$/m);
      assert.match(readFileSync(summaryFile, "utf8"), /Affected Workspace Packages/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
