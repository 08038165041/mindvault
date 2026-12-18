#!/usr/bin/env node
/**
 * Check that all environment variables declared in server/src/config.ts,
 * mcp/src/config.ts, web/.env.example, and runtime entrypoints are documented
 * in docs/environment-variables.md (and docs/mcp-env-variables.md for MCP).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function read(relPath) {
  return readFileSync(join(root, relPath), "utf8");
}

function walkTs(dirRel) {
  const out = [];
  const walk = (abs) => {
    for (const entry of readdirSync(abs)) {
      const full = join(abs, entry);
      if (statSync(full).isDirectory()) {
        walk(full);
      } else if (/\.(ts|tsx)$/.test(entry) && !/\.test\.(ts|tsx)$/.test(entry)) {
        out.push(full);
      }
    }
  };
  walk(join(root, dirRel));
  return out;
}

/** Extract top-level keys inside `const envSchema = z.object({ ... })`. */
function extractServerZodKeys() {
  const src = read("server/src/config.ts");
  const match = /const envSchema\s*=\s*z\.object\(\{([\s\S]*?)\n\}\);/.exec(src);
  if (!match) {
    throw new Error("Could not locate envSchema in server/src/config.ts");
  }
  const keys = [];
  for (const line of match[1].split("\n")) {
    const keyMatch = /^\s{2}([A-Z][A-Z0-9_]+)\s*:/.exec(line);
    if (keyMatch) keys.push(keyMatch[1]);
  }
  return keys;
}

/** Extract non-test `process.env.<VAR>` reads from server/src. */
function extractServerRuntimeVars() {
  const vars = new Set();
  for (const file of walkTs("server/src")) {
    const content = readFileSync(file, "utf8");
    for (const m of content.matchAll(/\bprocess\.env\.([A-Z][A-Z0-9_]+)/g)) {
      vars.add(m[1]);
    }
  }
  return [...vars];
}

/** Extract `env.<VAR>` / `process.env.<VAR>` reads from mcp/src/config.ts. */
function extractMcpConfigVars() {
  const src = read("mcp/src/config.ts");
  const vars = new Set();
  for (const m of src.matchAll(/\b(?:process\.env|env)\.([A-Z][A-Z0-9_]+)/g)) {
    vars.add(m[1]);
  }
  return [...vars];
}

/** Extract `name: "..."` entries from mcp/src/envReference.ts. */
function extractMcpEnvRefNames() {
  const src = read("mcp/src/envReference.ts");
  const names = [];
  for (const m of src.matchAll(/\bname:\s*"([A-Z][A-Z0-9_<>]+)"/g)) {
    names.push(m[1]);
  }
  return names;
}

/** Extract active and commented VITE_* / env keys from web/.env.example and web/src. */
function extractWebVars() {
  const vars = new Set();
  const example = read("web/.env.example");
  for (const line of example.split("\n")) {
    const m = /^#?\s*(VITE_[A-Z0-9_]+)=/.exec(line.trim());
    if (m) vars.add(m[1]);
  }
  for (const file of walkTs("web/src")) {
    const content = readFileSync(file, "utf8");
    for (const m of content.matchAll(/\bimport\.meta\.env\.(VITE_[A-Z0-9_]+)/g)) {
      vars.add(m[1]);
    }
  }
  return [...vars];
}

function isDocumentedIn(markdown, varName) {
  return markdown.includes(`\`${varName}\``);
}

const errors = [];

const unifiedDoc = read("docs/environment-variables.md");
const mcpDoc = read("docs/mcp-env-variables.md");

const serverVars = [...new Set([...extractServerZodKeys(), ...extractServerRuntimeVars()])].sort();
for (const v of serverVars) {
  if (!isDocumentedIn(unifiedDoc, v)) {
    errors.push(`Server var \`${v}\` is missing from docs/environment-variables.md`);
  }
}

const mcpConfigVars = extractMcpConfigVars().sort();
const mcpEnvRefNames = extractMcpEnvRefNames();
for (const v of mcpConfigVars) {
  if (!isDocumentedIn(unifiedDoc, v)) {
    errors.push(`MCP config var \`${v}\` is missing from docs/environment-variables.md`);
  }
  if (!mcpEnvRefNames.includes(v)) {
    errors.push(`MCP config var \`${v}\` is missing from mcp/src/envReference.ts`);
  }
}

for (const v of mcpEnvRefNames) {
  if (v.includes("<TOOL>")) continue;
  if (!isDocumentedIn(mcpDoc, v)) {
    errors.push(`MCP inventory var \`${v}\` is missing from docs/mcp-env-variables.md`);
  }
}

if (!mcpDoc.includes(`**${mcpEnvRefNames.length} variables** as of last generation.`)) {
  errors.push(
    `docs/mcp-env-variables.md count banner does not match ENV_VAR_DOCS (${mcpEnvRefNames.length})`,
  );
}

const webVars = extractWebVars().sort();
for (const v of webVars) {
  if (!isDocumentedIn(unifiedDoc, v)) {
    errors.push(`Web var \`${v}\` is missing from docs/environment-variables.md`);
  }
}

if (errors.length > 0) {
  console.error("Environment variable doc parity check failed:\n");
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log(
  `Env doc parity OK: ${serverVars.length} server, ${webVars.length} web, ${mcpConfigVars.length} mcp-config (${mcpEnvRefNames.length} mcp inventory) variables verified.`,
);
