#!/usr/bin/env node
/**
 * Unified Node (pnpm) + Rust (cargo) dependency audit runner for CI and local checks.
 *
 * Features:
 *   - Audits production JS dependencies (`pnpm audit --prod --audit-level=high --json`)
 *     and Rust workspace dependencies (`cargo audit --json` in `contract/`).
 *   - Enforces an explicit, time-bounded allowlist (`.github/audit-allowlist.json`).
 *   - Fails automatically on any expired allowlist entry or unallowlisted `pnpm.auditConfig`
 *     bypass in `package.json`.
 *   - Emits GitHub Actions PR annotations (`::error ...::`) and Markdown tables in
 *     `$GITHUB_STEP_SUMMARY`.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HIGH_SEVERITIES = new Set(["high", "critical"]);
const VALID_ECOSYSTEMS = new Set(["npm", "cargo"]);

export function parseArgs(argv) {
  const opts = {
    ecosystem: "all",
    allowlistPath: null,
    npmReportPath: null,
    cargoReportPath: null,
    now: new Date(),
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--ecosystem") {
      opts.ecosystem = argv[++i] ?? "";
    } else if (arg === "--allowlist") {
      opts.allowlistPath = argv[++i] ?? "";
    } else if (arg === "--npm-report") {
      opts.npmReportPath = argv[++i] ?? "";
    } else if (arg === "--cargo-report") {
      opts.cargoReportPath = argv[++i] ?? "";
    } else if (arg === "--now") {
      const parsed = new Date(argv[++i] ?? "");
      if (Number.isNaN(parsed.getTime())) {
        throw new Error("Invalid --now timestamp.");
      }
      opts.now = parsed;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!["all", "npm", "cargo"].includes(opts.ecosystem)) {
    throw new Error(`Invalid --ecosystem value "${opts.ecosystem}". Expected all, npm, or cargo.`);
  }

  return opts;
}

function parseExpiryEndUtcMs(dateStr) {
  if (typeof dateStr !== "string" || !ISO_DATE_RE.test(dateStr)) {
    return null;
  }
  const [year, month, day] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(year, month - 1, day, 23, 59, 59, 999));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return dt.getTime();
}

export function loadAllowlist(allowlistPath, now = new Date()) {
  if (!existsSync(allowlistPath)) {
    return { active: [], expired: [] };
  }

  const raw = JSON.parse(readFileSync(allowlistPath, "utf8"));
  if (!raw || !Array.isArray(raw.entries)) {
    throw new Error(`Invalid allowlist format in ${allowlistPath}: expected { "entries": [] }.`);
  }

  const nowMs = now.getTime();
  const active = [];
  const expired = [];

  for (let idx = 0; idx < raw.entries.length; idx += 1) {
    const entry = raw.entries[idx];
    if (!entry || typeof entry !== "object") {
      throw new Error(`Allowlist entry #${idx + 1} must be an object.`);
    }
    if (typeof entry.id !== "string" || entry.id.trim() === "") {
      throw new Error(`Allowlist entry #${idx + 1} is missing a valid "id".`);
    }
    if (!VALID_ECOSYSTEMS.has(entry.ecosystem)) {
      throw new Error(
        `Allowlist entry "${entry.id}" has invalid ecosystem "${entry.ecosystem}". Expected "npm" or "cargo".`,
      );
    }
    if (typeof entry.package !== "string" || entry.package.trim() === "") {
      throw new Error(`Allowlist entry "${entry.id}" is missing a valid "package".`);
    }
    if (typeof entry.justification !== "string" || entry.justification.trim() === "") {
      throw new Error(`Allowlist entry "${entry.id}" is missing a non-empty "justification".`);
    }

    const expiresMs = parseExpiryEndUtcMs(entry.expiresAt);
    if (expiresMs === null) {
      throw new Error(
        `Allowlist entry "${entry.id}" has invalid expiresAt "${entry.expiresAt}". Expected YYYY-MM-DD.`,
      );
    }

    const normalized = {
      id: entry.id.trim(),
      ecosystem: entry.ecosystem,
      package: entry.package.trim(),
      severity: typeof entry.severity === "string" ? entry.severity.toLowerCase() : "high",
      expiresAt: entry.expiresAt,
      justification: entry.justification.trim(),
      trackingIssue: typeof entry.trackingIssue === "string" ? entry.trackingIssue.trim() : "",
    };

    if (expiresMs < nowMs) {
      expired.push(normalized);
    } else {
      active.push(normalized);
    }
  }

  return { active, expired };
}

export function findUnallowlistedPackageJsonIgnores(packageJsonPath, activeAllowlist) {
  if (!existsSync(packageJsonPath)) {
    return [];
  }
  const pkg = JSON.parse(readFileSync(packageJsonPath, "utf8"));
  const auditConfig = pkg?.pnpm?.auditConfig;
  if (!auditConfig || typeof auditConfig !== "object") {
    return [];
  }

  const configuredIds = [
    ...(Array.isArray(auditConfig.ignoreCves) ? auditConfig.ignoreCves : []),
    ...(Array.isArray(auditConfig.ignoreGhsas) ? auditConfig.ignoreGhsas : []),
  ].filter((item) => typeof item === "string" && item.trim() !== "");

  const activeNpmIds = new Set(
    activeAllowlist
      .filter((entry) => entry.ecosystem === "npm")
      .map((entry) => entry.id.toUpperCase()),
  );

  return configuredIds.filter((id) => !activeNpmIds.has(id.trim().toUpperCase()));
}

function matchAllowlistEntry(identifiers, pkgName, ecosystem, activeAllowlist) {
  const normalizedIds = new Set(
    identifiers
      .filter((id) => typeof id === "string" && id.trim() !== "")
      .map((id) => id.trim().toUpperCase()),
  );
  return (
    activeAllowlist.find(
      (entry) =>
        entry.ecosystem === ecosystem &&
        normalizedIds.has(entry.id.toUpperCase()) &&
        (entry.package === "*" || entry.package === pkgName),
    ) ?? null
  );
}

export function evaluateNpmAudit(rawJson, activeAllowlist) {
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch (error) {
    throw new Error(`Failed to parse pnpm audit JSON output: ${error.message}`);
  }

  if (parsed?.error) {
    const code = parsed.error.code ?? "AUDIT_ERROR";
    const summary = parsed.error.summary ?? JSON.stringify(parsed.error);
    throw new Error(`pnpm audit registry error (${code}): ${summary}`);
  }

  const findings = [];

  if (parsed && typeof parsed.advisories === "object" && parsed.advisories !== null) {
    for (const adv of Object.values(parsed.advisories)) {
      if (!adv || typeof adv !== "object") continue;
      const severity = String(adv.severity ?? "unknown").toLowerCase();
      const pkg = String(adv.module_name ?? "unknown");
      const ghsa = typeof adv.github_advisory_id === "string" ? adv.github_advisory_id : "";
      const cves = Array.isArray(adv.cves) ? adv.cves.filter((c) => typeof c === "string") : [];
      const primaryId = ghsa || cves[0] || String(adv.id ?? "UNKNOWN");
      const allIds = [primaryId, ghsa, ...cves, adv.id !== undefined ? String(adv.id) : ""];
      const allowlistEntry = matchAllowlistEntry(allIds, pkg, "npm", activeAllowlist);
      const isBlockingSeverity = HIGH_SEVERITIES.has(severity);

      findings.push({
        ecosystem: "npm",
        package: pkg,
        version: String(adv.vulnerable_versions ?? "*"),
        id: primaryId,
        severity,
        title: String(adv.title ?? "Security advisory"),
        url: String(adv.url ?? ""),
        allowlisted: allowlistEntry !== null,
        allowlistEntry,
        blocking: isBlockingSeverity && allowlistEntry === null,
      });
    }
  } else if (parsed && typeof parsed.vulnerabilities === "object" && parsed.vulnerabilities !== null) {
    for (const [pkgName, vuln] of Object.entries(parsed.vulnerabilities)) {
      if (!vuln || typeof vuln !== "object") continue;
      const viaList = Array.isArray(vuln.via) ? vuln.via : [];
      for (const via of viaList) {
        if (!via || typeof via !== "object") continue;
        const severity = String(via.severity ?? vuln.severity ?? "unknown").toLowerCase();
        const url = String(via.url ?? "");
        const ghsaMatch = url.match(/GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}/i);
        const id = ghsaMatch ? ghsaMatch[0].toUpperCase() : String(via.source ?? "UNKNOWN");
        const allowlistEntry = matchAllowlistEntry([id], pkgName, "npm", activeAllowlist);
        const isBlockingSeverity = HIGH_SEVERITIES.has(severity);

        findings.push({
          ecosystem: "npm",
          package: pkgName,
          version: String(via.range ?? "*"),
          id,
          severity,
          title: String(via.title ?? "Security advisory"),
          url,
          allowlisted: allowlistEntry !== null,
          allowlistEntry,
          blocking: isBlockingSeverity && allowlistEntry === null,
        });
      }
    }
  } else {
    throw new Error("pnpm audit JSON did not contain 'advisories' or 'vulnerabilities'.");
  }

  return findings;
}

export function evaluateCargoAudit(rawJson, activeAllowlist) {
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch (error) {
    throw new Error(`Failed to parse cargo audit JSON output: ${error.message}`);
  }

  const vulnList = parsed?.vulnerabilities?.list;
  if (!Array.isArray(vulnList)) {
    throw new Error("cargo audit JSON did not contain 'vulnerabilities.list'.");
  }

  const findings = [];
  for (const item of vulnList) {
    const advisory = item?.advisory ?? {};
    const pkg = item?.package ?? {};
    const id = String(advisory.id ?? "UNKNOWN");
    const pkgName = String(pkg.name ?? advisory.package ?? "unknown");
    const version = String(pkg.version ?? "*");
    const allowlistEntry = matchAllowlistEntry([id], pkgName, "cargo", activeAllowlist);

    findings.push({
      ecosystem: "cargo",
      package: pkgName,
      version,
      id,
      severity: "high",
      title: String(advisory.title ?? "RustSec advisory"),
      url: String(advisory.url ?? ""),
      allowlisted: allowlistEntry !== null,
      allowlistEntry,
      blocking: allowlistEntry === null,
    });
  }

  const warnings = [];
  if (parsed?.warnings && typeof parsed.warnings === "object") {
    for (const [kind, list] of Object.entries(parsed.warnings)) {
      if (!Array.isArray(list)) continue;
      for (const warnItem of list) {
        const pkgName = String(warnItem?.package?.name ?? warnItem?.advisory?.package ?? "unknown");
        const version = String(warnItem?.package?.version ?? "*");
        const id = String(warnItem?.advisory?.id ?? kind.toUpperCase());
        const title = String(warnItem?.advisory?.title ?? `Crate ${kind}`);
        warnings.push({ kind, package: pkgName, version, id, title });
      }
    }
  }

  return { findings, warnings };
}

function escapeCell(text) {
  return String(text ?? "")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ")
    .trim();
}

function escapeAnnotation(text) {
  return String(text ?? "")
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A");
}

export function formatMarkdownSummary({
  ecosystemsChecked,
  findings,
  warnings,
  expiredAllowlist,
  activeAllowlist,
  unallowlistedPkgIgnores,
}) {
  const lines = ["### Dependency Security Audit", ""];
  lines.push(`- **Ecosystems audited:** ${ecosystemsChecked.join(", ")}`);
  lines.push(
    `- **Blocking findings:** ${findings.filter((f) => f.blocking).length} | **Allowlisted:** ${findings.filter((f) => f.allowlisted).length} | **Expired allowlist entries:** ${expiredAllowlist.length}`,
  );
  lines.push("");

  if (expiredAllowlist.length > 0) {
    lines.push("#### Expired Allowlist Entries (Action Required)", "");
    lines.push("| Advisory ID | Ecosystem | Package | Expired On | Justification |");
    lines.push("| --- | --- | --- | --- | --- |");
    for (const entry of expiredAllowlist) {
      lines.push(
        `| \`${escapeCell(entry.id)}\` | ${escapeCell(entry.ecosystem)} | \`${escapeCell(entry.package)}\` | ${escapeCell(entry.expiresAt)} | ${escapeCell(entry.justification)} |`,
      );
    }
    lines.push("");
  }

  if (unallowlistedPkgIgnores.length > 0) {
    lines.push("#### Unallowlisted `pnpm.auditConfig` Ignores", "");
    lines.push(
      `The following advisories in \`package.json\` lack a non-expired entry in \`.github/audit-allowlist.json\`: ${unallowlistedPkgIgnores.map((id) => `\`${escapeCell(id)}\``).join(", ")}`,
    );
    lines.push("");
  }

  if (findings.length === 0) {
    lines.push("No high/critical security advisories found.", "");
  } else {
    lines.push("#### Advisories", "");
    lines.push("| Ecosystem | Package | Advisory | Severity | Status | Title |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const finding of findings) {
      const advLabel = finding.url
        ? `[${escapeCell(finding.id)}](${finding.url})`
        : `\`${escapeCell(finding.id)}\``;
      const status = finding.blocking
        ? "FAIL (unallowlisted)"
        : finding.allowlisted
          ? `ALLOWLISTED (until ${finding.allowlistEntry.expiresAt})`
          : "INFO (below threshold)";
      lines.push(
        `| ${escapeCell(finding.ecosystem)} | \`${escapeCell(finding.package)}@${escapeCell(finding.version)}\` | ${advLabel} | ${escapeCell(finding.severity.toUpperCase())} | ${escapeCell(status)} | ${escapeCell(finding.title)} |`,
      );
    }
    lines.push("");
  }

  if (warnings.length > 0) {
    lines.push("#### RustSec Informational Warnings", "");
    lines.push("| Crate | Type | ID | Detail |");
    lines.push("| --- | --- | --- | --- |");
    for (const w of warnings) {
      lines.push(
        `| \`${escapeCell(w.package)}@${escapeCell(w.version)}\` | ${escapeCell(w.kind)} | \`${escapeCell(w.id)}\` | ${escapeCell(w.title)} |`,
      );
    }
    lines.push("");
  }

  if (activeAllowlist.length > 0) {
    lines.push("#### Active Allowlist Entries", "");
    lines.push("| Advisory ID | Ecosystem | Package | Expires | Justification |");
    lines.push("| --- | --- | --- | --- | --- |");
    for (const entry of activeAllowlist) {
      lines.push(
        `| \`${escapeCell(entry.id)}\` | ${escapeCell(entry.ecosystem)} | \`${escapeCell(entry.package)}\` | ${escapeCell(entry.expiresAt)} | ${escapeCell(entry.justification)} |`,
      );
    }
    lines.push("");
  }

  return lines.join("\n");
}

function runCommandJson(cmd, args, cwd) {
  const result = spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
  });

  if (result.error) {
    throw result.error;
  }

  const stdout = (result.stdout ?? "").trim();
  if (!stdout) {
    const stderr = (result.stderr ?? "").trim();
    throw new Error(`${cmd} ${args.join(" ")} produced no JSON output (exit ${result.status}): ${stderr}`);
  }
  return stdout;
}

export function main(argv = process.argv.slice(2), io = { log: console.log, error: console.error }) {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(scriptDir, "..");
  const opts = parseArgs(argv);

  const allowlistPath = opts.allowlistPath
    ? path.resolve(opts.allowlistPath)
    : path.join(repoRoot, ".github", "audit-allowlist.json");

  const { active: activeAllowlist, expired: expiredAllowlist } = loadAllowlist(
    allowlistPath,
    opts.now,
  );

  for (const entry of expiredAllowlist) {
    io.log(
      `::error file=.github/audit-allowlist.json,title=Expired audit allowlist entry ${escapeAnnotation(entry.id)}::Allowlist entry for ${escapeAnnotation(entry.ecosystem)}/${escapeAnnotation(entry.package)} expired on ${escapeAnnotation(entry.expiresAt)}. Remove it or renew with justification.`,
    );
  }

  const unallowlistedPkgIgnores = findUnallowlistedPackageJsonIgnores(
    path.join(repoRoot, "package.json"),
    activeAllowlist,
  );
  if (unallowlistedPkgIgnores.length > 0) {
    io.log(
      `::error file=package.json,title=Unallowlisted pnpm.auditConfig ignores::package.json ignores ${escapeAnnotation(unallowlistedPkgIgnores.join(", "))} without a non-expired entry in .github/audit-allowlist.json.`,
    );
  }

  const findings = [];
  const warnings = [];
  const ecosystemsChecked = [];

  if (opts.ecosystem === "all" || opts.ecosystem === "npm") {
    ecosystemsChecked.push("npm");
    const npmRaw = opts.npmReportPath
      ? readFileSync(path.resolve(opts.npmReportPath), "utf8")
      : runCommandJson("pnpm", ["audit", "--prod", "--audit-level=high", "--json"], repoRoot);
    const npmFindings = evaluateNpmAudit(npmRaw, activeAllowlist);
    findings.push(...npmFindings);

    for (const finding of npmFindings) {
      if (finding.blocking) {
        const detail = finding.url ? `${finding.title} (${finding.url})` : finding.title;
        io.log(
          `::error file=pnpm-lock.yaml,title=${escapeAnnotation(finding.severity.toUpperCase())} npm advisory ${escapeAnnotation(finding.id)} (${escapeAnnotation(finding.package)}):: ${escapeAnnotation(detail)}`,
        );
      }
    }
  }

  if (opts.ecosystem === "all" || opts.ecosystem === "cargo") {
    ecosystemsChecked.push("cargo");
    const cargoRaw = opts.cargoReportPath
      ? readFileSync(path.resolve(opts.cargoReportPath), "utf8")
      : runCommandJson("cargo", ["audit", "--json"], path.join(repoRoot, "contract"));
    const { findings: cargoFindings, warnings: cargoWarnings } = evaluateCargoAudit(
      cargoRaw,
      activeAllowlist,
    );
    findings.push(...cargoFindings);
    warnings.push(...cargoWarnings);

    for (const finding of cargoFindings) {
      if (finding.blocking) {
        const detail = finding.url ? `${finding.title} (${finding.url})` : finding.title;
        io.log(
          `::error file=contract/Cargo.lock,title=RustSec advisory ${escapeAnnotation(finding.id)} (${escapeAnnotation(finding.package)}@${escapeAnnotation(finding.version)}):: ${escapeAnnotation(detail)}`,
        );
      }
    }
  }

  const markdown = formatMarkdownSummary({
    ecosystemsChecked,
    findings,
    warnings,
    expiredAllowlist,
    activeAllowlist,
    unallowlistedPkgIgnores,
  });

  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`, "utf8");
  }
  io.log(markdown);

  const hasFailure =
    expiredAllowlist.length > 0 ||
    unallowlistedPkgIgnores.length > 0 ||
    findings.some((finding) => finding.blocking);

  if (hasFailure) {
    io.error("Dependency security audit failed.");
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
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
