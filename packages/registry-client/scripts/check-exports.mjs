#!/usr/bin/env node
/**
 * Package export & declaration verification script for @mindvault/registry-client (#444).
 *
 * Mirrors publint and @arethetypeswrong/cli invariants without requiring network
 * access or external binaries:
 *   1. Validates package.json metadata (`sideEffects: false`, `main`, `module`, `types`, `exports`).
 *   2. Verifies `"types"` precedes `"default"` in every conditional export entry.
 *   3. Verifies zero stale `vitest.config.{js,d.ts,js.map,d.ts.map}` files exist.
 *   4. Verifies every exported ESM/CJS runtime and `.d.ts` target exists on disk.
 *   5. Scans all emitted `.d.ts` and `.js` files for broken relative imports/exports.
 *   6. Loads every subpath via both ESM `import()` and CJS `createRequire()`.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkgJson = JSON.parse(readFileSync(path.join(pkgDir, "package.json"), "utf8"));

const errors = [];

function assert(condition, message) {
  if (!condition) {
    errors.push(message);
  }
}

// 1. Stale config artifact check
for (const stale of [
  "vitest.config.js",
  "vitest.config.js.map",
  "vitest.config.d.ts",
  "vitest.config.d.ts.map",
]) {
  assert(!existsSync(path.join(pkgDir, stale)), `Stale build artifact present: ${stale}`);
}

// 2. Package metadata & exports shape
assert(pkgJson.sideEffects === false, 'package.json must set "sideEffects": false');
assert(typeof pkgJson.main === "string", 'package.json must define "main"');
assert(typeof pkgJson.module === "string", 'package.json must define "module"');
assert(typeof pkgJson.types === "string", 'package.json must define "types"');

const requiredSubpaths = [".", "./networks", "./validate", "./errors"];
for (const subpath of requiredSubpaths) {
  const entry = pkgJson.exports?.[subpath];
  assert(entry && typeof entry === "object", `Missing exports entry for "${subpath}"`);
  if (!entry || typeof entry !== "object") continue;

  for (const condition of ["import", "require"]) {
    const branch = entry[condition];
    assert(
      branch && typeof branch === "object",
      `Missing "${condition}" condition in exports["${subpath}"]`,
    );
    if (!branch || typeof branch !== "object") continue;

    const keys = Object.keys(branch);
    assert(
      keys[0] === "types",
      `exports["${subpath}"].${condition} must declare "types" before "default" (got: ${keys.join(", ")})`,
    );

    for (const targetKey of ["types", "default"]) {
      const relTarget = branch[targetKey];
      assert(
        typeof relTarget === "string" && relTarget.startsWith("./dist/"),
        `exports["${subpath}"].${condition}.${targetKey} must point inside ./dist/`,
      );
      if (typeof relTarget === "string") {
        const absTarget = path.resolve(pkgDir, relTarget);
        assert(
          existsSync(absTarget),
          `Missing build output for exports["${subpath}"].${condition}.${targetKey}: ${relTarget}`,
        );
      }
    }
  }
}

for (const field of ["main", "module", "types"]) {
  if (typeof pkgJson[field] === "string") {
    assert(
      existsSync(path.resolve(pkgDir, pkgJson[field])),
      `Missing build output for package.json "${field}": ${pkgJson[field]}`,
    );
  }
}

// 3. Module boundary markers (attw CJS/ESM masquerading prevention)
for (const [subDir, expectedType] of [
  ["dist/esm", "module"],
  ["dist/cjs", "commonjs"],
]) {
  const markerPath = path.join(pkgDir, subDir, "package.json");
  assert(existsSync(markerPath), `Missing module marker: ${subDir}/package.json`);
  if (existsSync(markerPath)) {
    const marker = JSON.parse(readFileSync(markerPath, "utf8"));
    assert(
      marker.type === expectedType,
      `${subDir}/package.json must have "type": "${expectedType}" (got "${marker.type}")`,
    );
  }
}

// 4. Scan all emitted .d.ts and .js files for broken relative imports
function collectFiles(dir, predicate, acc = []) {
  if (!existsSync(dir)) return acc;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(full, predicate, acc);
    } else if (predicate(full)) {
      acc.push(full);
    }
  }
  return acc;
}

const RELATIVE_IMPORT_RE = /(?:from|import)\s*["'](\.[^"']+)["']/g;
const RELATIVE_REQUIRE_RE = /require\(\s*["'](\.[^"']+)["']\s*\)/g;

for (const file of collectFiles(path.join(pkgDir, "dist"), (f) => f.endsWith(".d.ts"))) {
  const source = readFileSync(file, "utf8");
  for (const match of source.matchAll(RELATIVE_IMPORT_RE)) {
    const spec = match[1];
    assert(
      spec.endsWith(".js"),
      `Declaration ${path.relative(pkgDir, file)} uses non-.js relative specifier "${spec}"`,
    );
    const resolvedDts = path.resolve(path.dirname(file), spec.replace(/\.js$/, ".d.ts"));
    assert(
      existsSync(resolvedDts),
      `Broken .d.ts import "${spec}" in ${path.relative(pkgDir, file)}`,
    );
  }
}

for (const file of collectFiles(path.join(pkgDir, "dist", "esm"), (f) => f.endsWith(".js"))) {
  const source = readFileSync(file, "utf8");
  for (const match of source.matchAll(RELATIVE_IMPORT_RE)) {
    const spec = match[1];
    assert(
      spec.endsWith(".js"),
      `ESM file ${path.relative(pkgDir, file)} uses non-.js relative specifier "${spec}"`,
    );
    const resolvedJs = path.resolve(path.dirname(file), spec);
    assert(existsSync(resolvedJs), `Broken ESM import "${spec}" in ${path.relative(pkgDir, file)}`);
  }
}

for (const file of collectFiles(path.join(pkgDir, "dist", "cjs"), (f) => f.endsWith(".js"))) {
  const source = readFileSync(file, "utf8");
  for (const match of source.matchAll(RELATIVE_REQUIRE_RE)) {
    const spec = match[1];
    const resolvedJs = path.resolve(path.dirname(file), spec);
    assert(
      existsSync(resolvedJs),
      `Broken CJS require("${spec}") in ${path.relative(pkgDir, file)}`,
    );
  }
}

// 5. Runtime resolution check for every subpath (ESM + CJS)
const expectedSymbols = {
  ".": ["createRegistryClient", "networks", "validateNetworkConfig", "parseContractError"],
  "./networks": ["networks", "getNetworkPreset", "resolveStellarNetwork"],
  "./validate": ["validateNetworkConfig", "normalizeX402Network", "X402_NETWORK_IDS"],
  "./errors": ["parseContractError", "isRegistryContractError", "RegistryContractError"],
};

const require = createRequire(import.meta.url);

if (errors.length === 0) {
  for (const subpath of requiredSubpaths) {
    const entry = pkgJson.exports[subpath];
    const esmUrl = pathToFileURL(path.resolve(pkgDir, entry.import.default)).href;
    const cjsPath = path.resolve(pkgDir, entry.require.default);

    const esmMod = await import(esmUrl);
    const cjsMod = require(cjsPath);

    for (const symbol of expectedSymbols[subpath]) {
      assert(symbol in esmMod, `ESM export "${subpath}" missing symbol "${symbol}"`);
      assert(symbol in cjsMod, `CJS export "${subpath}" missing symbol "${symbol}"`);
    }
  }
}

if (errors.length > 0) {
  console.error("Export validation failed for @mindvault/registry-client:");
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log(
  `Export validation passed for @mindvault/registry-client (${requiredSubpaths.join(", ")}; ESM + CJS + .d.ts).`,
);
