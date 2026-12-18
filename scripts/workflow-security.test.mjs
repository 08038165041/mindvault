import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workflowsDir = path.join(repoRoot, ".github", "workflows");
const workflowFiles = readdirSync(workflowsDir)
  .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
  .sort();

const SHA_PIN_RE = /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*@[0-9a-f]{40}\s+#\s+\S+/;

describe("GitHub Actions workflow security (#453 & #454)", () => {
  it("pins every third-party action across .github/workflows/*.yml to a 40-char commit SHA", () => {
    assert.ok(workflowFiles.length >= 9, "expected all repository workflows to exist");

    for (const file of workflowFiles) {
      const content = readFileSync(path.join(workflowsDir, file), "utf8");
      const lines = content.split(/\r?\n/);

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const usesMatch = line.match(/^\s*(?:#\s*)?(?:-\s*)?uses:\s*(.+)$/);
        if (!usesMatch) continue;
        const spec = usesMatch[1].trim();
        if (spec.startsWith("./") || spec.startsWith("docker://")) continue;

        assert.match(
          spec,
          SHA_PIN_RE,
          `${file}:${i + 1} has unpinned or uncommented action reference: ${spec}`,
        );
      }
    }
  });

  it("declares explicit top-level and job-level permissions on every workflow", () => {
    for (const file of workflowFiles) {
      const content = readFileSync(path.join(workflowsDir, file), "utf8");
      assert.match(
        content,
        /^permissions:\s*(?:\{\}|$)/m,
        `${file} must declare a top-level permissions block`,
      );

      const jobsIdx = content.indexOf("\njobs:");
      assert.ok(jobsIdx !== -1, `${file} must declare jobs:`);
      const jobsSection = content.slice(jobsIdx);
      const jobHeaders = [...jobsSection.matchAll(/^  ([a-zA-Z0-9_-]+):\s*$/gm)];
      assert.ok(jobHeaders.length > 0, `${file} must contain at least one job`);

      for (let i = 0; i < jobHeaders.length; i++) {
        const start = jobHeaders[i].index ?? 0;
        const end =
          i + 1 < jobHeaders.length
            ? (jobHeaders[i + 1].index ?? jobsSection.length)
            : jobsSection.length;
        const jobBlock = jobsSection.slice(start, end);
        assert.match(
          jobBlock,
          /^    permissions:\s*(?:\{\}|$)/m,
          `${file} job "${jobHeaders[i][1]}" must declare explicit minimal permissions`,
        );
      }
    }
  });

  it("configures dependabot.yml for github-actions updates", () => {
    const dependabot = readFileSync(path.join(repoRoot, ".github", "dependabot.yml"), "utf8");
    assert.match(dependabot, /package-ecosystem:\s*"github-actions"/);
  });

  it("configures pr.yml with concurrency cancellation and parallel package test jobs", () => {
    const prYml = readFileSync(path.join(workflowsDir, "pr.yml"), "utf8");
    assert.match(prYml, /^concurrency:/m);
    assert.match(prYml, /cancel-in-progress:\s*true/);

    for (const jobId of [
      "lint-format",
      "test-registry-client",
      "test-server",
      "test-web",
      "test-mcp",
    ]) {
      assert.match(prYml, new RegExp(`^  ${jobId}:`, "m"), `pr.yml missing job ${jobId}`);
    }
    assert.match(prYml, /GITHUB_STEP_SUMMARY|scripts\/coverage-summary\.mjs/);
  });
});
