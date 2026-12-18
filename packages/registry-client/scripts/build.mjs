#!/usr/bin/env node
/**
 * Dual ESM + CJS build script for @mindvault/registry-client (#444).
 *
 * Emits:
 *   - dist/esm/ (+ package.json { "type": "module" })
 *   - dist/cjs/ (+ package.json { "type": "commonjs" })
 */

import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(pkgDir, "dist");
const esmDir = path.join(distDir, "esm");
const cjsDir = path.join(distDir, "cjs");
const cjsTmpDir = path.join(pkgDir, ".cjs-build-tmp");

const require = createRequire(import.meta.url);
const tscBin = require.resolve("typescript/bin/tsc");

function runTsc(tsconfigPath) {
  execFileSync(process.execPath, [tscBin, "-p", tsconfigPath], {
    cwd: pkgDir,
    stdio: "inherit",
  });
}

rmSync(distDir, { recursive: true, force: true });
rmSync(cjsTmpDir, { recursive: true, force: true });

// 1. Build ESM output (dist/esm)
runTsc(path.join(pkgDir, "tsconfig.json"));
mkdirSync(esmDir, { recursive: true });
writeFileSync(
  path.join(esmDir, "package.json"),
  JSON.stringify({ type: "module" }, null, 2) + "\n",
);

// 2. Build CJS output (dist/cjs) using an isolated commonjs package boundary
try {
  mkdirSync(cjsTmpDir, { recursive: true });
  cpSync(path.join(pkgDir, "src"), path.join(cjsTmpDir, "src"), {
    recursive: true,
    filter: (srcPath) => !srcPath.endsWith(".test.ts"),
  });

  writeFileSync(
    path.join(cjsTmpDir, "package.json"),
    JSON.stringify({ type: "commonjs" }, null, 2) + "\n",
  );

  writeFileSync(
    path.join(cjsTmpDir, "tsconfig.json"),
    JSON.stringify(
      {
        extends: "../tsconfig.json",
        compilerOptions: {
          outDir: "../dist/cjs",
          rootDir: "src",
          module: "NodeNext",
          moduleResolution: "NodeNext",
        },
        include: ["src/**/*"],
        exclude: ["src/**/*.test.ts"],
      },
      null,
      2,
    ) + "\n",
  );

  runTsc(path.join(cjsTmpDir, "tsconfig.json"));
  mkdirSync(cjsDir, { recursive: true });
  writeFileSync(
    path.join(cjsDir, "package.json"),
    JSON.stringify({ type: "commonjs" }, null, 2) + "\n",
  );
} finally {
  rmSync(cjsTmpDir, { recursive: true, force: true });
}
