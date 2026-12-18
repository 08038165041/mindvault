#!/usr/bin/env node
/**
 * Compute affected MindVault workspace packages from a list of changed file
 * paths (or via `git diff --name-only`), emit GitHub Actions outputs, and
 * render an affected-package summary to `$GITHUB_STEP_SUMMARY`.
 *
 * Workspace dependency graph:
 *   packages/registry-client -> server, web, mcp
 *   root manifests / configs -> all JS/TS packages + contract (if lock/ci)
 */

import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const WORKSPACE_PACKAGES = [
  { key: "registry_client", name: "@mindvault/registry-client", dir: "packages/registry-client" },
  { key: "server", name: "@mindvault/server", dir: "server" },
  { key: "web", name: "@mindvault/web", dir: "web" },
  { key: "mcp", name: "@mindvault/mcp", dir: "mcp" },
];

const SHARED_NODE_ROOT_FILES = new Set([
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  ".eslintrc.cjs",
  ".prettierrc",
  "prettier.config.js",
  ".github/workflows/pr.yml",
]);

export function computeAffectedPackages(changedFiles) {
  const affected = {
    registry_client: false,
    server: false,
    web: false,
    mcp: false,
    contract: false,
  };

  for (const rawFile of changedFiles) {
    const file = rawFile.trim().replace(/\\/g, "/");
    if (!file) continue;

    if (file.startsWith("contract/")) {
      affected.contract = true;
    }

    if (file.startsWith("packages/registry-client/") || SHARED_NODE_ROOT_FILES.has(file)) {
      affected.registry_client = true;
      affected.server = true;
      affected.web = true;
      affected.mcp = true;
      continue;
    }

    if (file.startsWith("server/")) {
      affected.server = true;
    }
    if (file.startsWith("web/")) {
      affected.web = true;
    }
    if (file.startsWith("mcp/") || file.startsWith("tests/")) {
      affected.mcp = true;
    }
    if (file.startsWith("scripts/")) {
      affected.registry_client = true;
    }
  }

  const matrix = WORKSPACE_PACKAGES.filter((pkg) => affected[pkg.key]).map((pkg) => ({
    name: pkg.name,
    key: pkg.key,
    dir: pkg.dir,
  }));

  return { affected, matrix };
}

export function formatAffectedMarkdown(changedFiles, result) {
  const lines = [
    "### Affected Workspace Packages",
    "",
    `Changed files inspected: **${changedFiles.length}**`,
    "",
    "| Target | Affected |",
    "| --- | :---: |",
    ...WORKSPACE_PACKAGES.map(
      (pkg) => `| \`${pkg.name}\` | ${result.affected[pkg.key] ? "yes" : "no"} |`,
    ),
    `| \`contract (vault-registry)\` | ${result.affected.contract ? "yes" : "no"} |`,
    "",
  ];
  return lines.join("\n");
}

export function parseArgs(argv) {
  const opts = {
    base: undefined,
    head: "HEAD",
    files: undefined,
    outputFile: process.env.GITHUB_OUTPUT,
    summaryFile: process.env.GITHUB_STEP_SUMMARY,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--base" && i + 1 < argv.length) {
      opts.base = argv[++i];
    } else if (arg === "--head" && i + 1 < argv.length) {
      opts.head = argv[++i];
    } else if (arg === "--files" && i + 1 < argv.length) {
      opts.files = argv[++i].split(",").filter(Boolean);
    } else if (arg === "--output-file" && i + 1 < argv.length) {
      opts.outputFile = argv[++i];
    } else if (arg === "--summary-file" && i + 1 < argv.length) {
      opts.summaryFile = argv[++i];
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }

  return opts;
}

export function getChangedFilesFromGit(base, head = "HEAD", cwd = process.cwd()) {
  if (base) {
    const out = execFileSync("git", ["diff", "--name-only", base, head], {
      cwd,
      encoding: "utf8",
    });
    return out.split(/\r?\n/).filter(Boolean);
  }
  const out = execFileSync("git", ["diff", "--name-only", "HEAD~1", "HEAD"], {
    cwd,
    encoding: "utf8",
  });
  return out.split(/\r?\n/).filter(Boolean);
}

export function main(argv = process.argv.slice(2), deps = {}) {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(scriptDir, "..");
  const opts = parseArgs(argv);

  let changedFiles = opts.files;
  if (!changedFiles) {
    try {
      changedFiles = (deps.getChangedFiles ?? getChangedFilesFromGit)(
        opts.base,
        opts.head,
        repoRoot,
      );
    } catch {
      changedFiles = ["package.json", "contract/Cargo.toml"];
    }
  }

  const result = computeAffectedPackages(changedFiles);
  const markdown = formatAffectedMarkdown(changedFiles, result);
  process.stdout.write(markdown);

  if (opts.outputFile) {
    const outputLines = [
      `registry_client=${result.affected.registry_client}`,
      `server=${result.affected.server}`,
      `web=${result.affected.web}`,
      `mcp=${result.affected.mcp}`,
      `contract=${result.affected.contract}`,
      `matrix=${JSON.stringify({ include: result.matrix })}`,
    ];
    appendFileSync(opts.outputFile, `${outputLines.join("\n")}\n`, "utf8");
  }

  if (opts.summaryFile) {
    appendFileSync(opts.summaryFile, `${markdown}\n`, "utf8");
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
