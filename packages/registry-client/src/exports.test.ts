import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it, expect } from "vitest";

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkgJson = JSON.parse(readFileSync(path.join(pkgDir, "package.json"), "utf8")) as {
  type?: string;
  sideEffects?: boolean;
  main?: string;
  module?: string;
  types?: string;
  scripts?: Record<string, string>;
  exports?: Record<
    string,
    | string
    | {
        import?: { types?: string; default?: string };
        require?: { types?: string; default?: string };
      }
  >;
};
const tsconfigJson = JSON.parse(readFileSync(path.join(pkgDir, "tsconfig.json"), "utf8")) as {
  compilerOptions?: { outDir?: string; rootDir?: string };
  exclude?: string[];
};

const REQUIRED_SUBPATHS = [".", "./networks", "./validate", "./errors"] as const;

function collectFiles(dir: string, suffix: string, acc: string[] = []): string[] {
  if (!existsSync(dir)) return acc;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(full, suffix, acc);
    } else if (full.endsWith(suffix)) {
      acc.push(full);
    }
  }
  return acc;
}

describe("@mindvault/registry-client package exports (#444)", () => {
  it("contains no stale compiled vitest.config build artifacts", () => {
    for (const stale of [
      "vitest.config.js",
      "vitest.config.js.map",
      "vitest.config.d.ts",
      "vitest.config.d.ts.map",
    ]) {
      expect(existsSync(path.join(pkgDir, stale)), `${stale} must not exist`).toBe(false);
    }
    expect(existsSync(path.join(pkgDir, "vitest.config.ts"))).toBe(true);
  });

  it("excludes config and test files in tsconfig.json and emits to dist/esm", () => {
    expect(tsconfigJson.compilerOptions?.outDir).toBe("dist/esm");
    expect(tsconfigJson.compilerOptions?.rootDir).toBe("src");
    expect(tsconfigJson.exclude).toEqual(
      expect.arrayContaining(["vitest.config.ts", "src/**/*.test.ts"]),
    );
  });

  it("declares sideEffects: false, dual ESM/CJS exports map, and check:exports script", () => {
    expect(pkgJson.sideEffects).toBe(false);
    expect(pkgJson.type).toBe("module");
    expect(pkgJson.main).toBe("./dist/cjs/index.js");
    expect(pkgJson.module).toBe("./dist/esm/index.js");
    expect(pkgJson.types).toBe("./dist/cjs/index.d.ts");
    expect(pkgJson.scripts?.["check:exports"]).toBeTruthy();

    for (const subpath of REQUIRED_SUBPATHS) {
      const entry = pkgJson.exports?.[subpath];
      expect(entry && typeof entry === "object", `missing export "${subpath}"`).toBe(true);
      if (!entry || typeof entry !== "object") continue;

      for (const mode of ["import", "require"] as const) {
        const branch = entry[mode];
        expect(branch).toBeDefined();
        expect(Object.keys(branch!)[0]).toBe("types");
        expect(branch?.types).toMatch(/^\.\/dist\/(esm|cjs)\/.*\.d\.ts$/);
        expect(branch?.default).toMatch(/^\.\/dist\/(esm|cjs)\/.*\.js$/);
      }
    }
  });

  const distBuilt = existsSync(path.join(pkgDir, "dist", "esm", "index.js"));

  it.runIf(distBuilt)(
    "resolves every ESM and CJS subpath export with zero broken .d.ts imports",
    async () => {
      // Verify ESM/CJS module type markers
      const esmMarker = JSON.parse(
        readFileSync(path.join(pkgDir, "dist", "esm", "package.json"), "utf8"),
      ) as { type?: string };
      const cjsMarker = JSON.parse(
        readFileSync(path.join(pkgDir, "dist", "cjs", "package.json"), "utf8"),
      ) as { type?: string };
      expect(esmMarker.type).toBe("module");
      expect(cjsMarker.type).toBe("commonjs");

      // Verify all .d.ts relative specifiers resolve cleanly
      const relImportRe = /(?:from|import)\s*["'](\.[^"']+)["']/g;
      const dtsFiles = collectFiles(path.join(pkgDir, "dist"), ".d.ts");
      expect(dtsFiles.length).toBeGreaterThan(0);

      for (const file of dtsFiles) {
        const source = readFileSync(file, "utf8");
        for (const match of source.matchAll(relImportRe)) {
          const spec = match[1];
          expect(spec.endsWith(".js"), `${file} has non-.js relative import ${spec}`).toBe(true);
          const resolved = path.resolve(path.dirname(file), spec.replace(/\.js$/, ".d.ts"));
          expect(existsSync(resolved), `broken .d.ts target ${resolved} from ${file}`).toBe(true);
        }
      }

      // Verify live ESM import() and CJS require() for each subpath
      const require = createRequire(import.meta.url);
      const expectedSymbols: Record<(typeof REQUIRED_SUBPATHS)[number], string[]> = {
        ".": ["createRegistryClient", "networks", "validateNetworkConfig", "parseContractError"],
        "./networks": ["networks", "getNetworkPreset", "resolveStellarNetwork"],
        "./validate": ["validateNetworkConfig", "normalizeX402Network", "X402_NETWORK_IDS"],
        "./errors": ["parseContractError", "isRegistryContractError", "RegistryContractError"],
      };

      for (const subpath of REQUIRED_SUBPATHS) {
        const entry = pkgJson.exports![subpath];
        if (!entry || typeof entry !== "object") continue;

        const esmTarget = path.resolve(pkgDir, entry.import!.default!);
        const cjsTarget = path.resolve(pkgDir, entry.require!.default!);
        expect(existsSync(esmTarget)).toBe(true);
        expect(existsSync(cjsTarget)).toBe(true);

        const esmMod = (await import(pathToFileURL(esmTarget).href)) as Record<string, unknown>;
        const cjsMod = require(cjsTarget) as Record<string, unknown>;

        for (const sym of expectedSymbols[subpath]) {
          expect(sym in esmMod, `ESM "${subpath}" missing ${sym}`).toBe(true);
          expect(sym in cjsMod, `CJS "${subpath}" missing ${sym}`).toBe(true);
        }
      }
    },
  );
});
