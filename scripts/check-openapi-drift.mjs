#!/usr/bin/env node
/**
 * Verify `server/src/openapi.ts` stays in sync with Express routes under
 * `server/src/routes/` and has valid internal `$ref` pointers.
 *
 * Usage:
 *   node scripts/check-openapi-drift.mjs
 *   node scripts/check-openapi-drift.mjs --base <sha> --head <sha>
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete"]);

export function parseArgs(argv) {
  const opts = {
    base: null,
    head: null,
    strict: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--base") {
      opts.base = argv[++i] ?? null;
    } else if (arg === "--head") {
      opts.head = argv[++i] ?? null;
    } else if (arg === "--strict") {
      opts.strict = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return opts;
}

export function loadOpenApiSpec(openapiPath) {
  const source = readFileSync(openapiPath, "utf8");
  const transformed = source
    .replace(/\bexport\s+const\s+openApiSpec\s*=\s*/, "const openApiSpec = ")
    .replace(/\}\s+as\s+const\s*;?\s*$/, "};\nreturn openApiSpec;");

  const factory = new Function(transformed);
  const spec = factory();
  if (!spec || typeof spec !== "object" || typeof spec.paths !== "object") {
    throw new Error(`Invalid OpenAPI spec object in ${openapiPath}.`);
  }
  return spec;
}

export function validateOpenApiRefs(spec) {
  const errors = [];
  const schemas = spec?.components?.schemas ?? {};
  const securitySchemes = spec?.components?.securitySchemes ?? {};

  function walk(node, pointer) {
    if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, `${pointer}[${index}]`));
      return;
    }
    if (!node || typeof node !== "object") {
      return;
    }

    if (typeof node.$ref === "string") {
      const ref = node.$ref;
      if (ref.startsWith("#/components/schemas/")) {
        const schemaName = ref.slice("#/components/schemas/".length);
        if (!Object.prototype.hasOwnProperty.call(schemas, schemaName)) {
          errors.push(`Broken $ref "${ref}" at ${pointer}: schema "${schemaName}" not found.`);
        }
      } else if (ref.startsWith("#/components/securitySchemes/")) {
        const schemeName = ref.slice("#/components/securitySchemes/".length);
        if (!Object.prototype.hasOwnProperty.call(securitySchemes, schemeName)) {
          errors.push(
            `Broken $ref "${ref}" at ${pointer}: securityScheme "${schemeName}" not found.`,
          );
        }
      }
    }

    for (const [key, value] of Object.entries(node)) {
      walk(value, `${pointer}.${key}`);
    }
  }

  walk(spec, "$");
  return errors;
}

export function normalizeExpressPath(expressPath) {
  return expressPath.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
}

export function extractRoutesFromSource(source, fileLabel = "<unknown>") {
  const routes = [];
  const routeRegex = /\brouter\.(get|post|put|patch|delete)\(\s*(["'`])([^"'`]+)\2/gs;
  let match;
  while ((match = routeRegex.exec(source)) !== null) {
    routes.push({
      method: match[1].toLowerCase(),
      path: normalizeExpressPath(match[3]),
      sourceFile: fileLabel,
    });
  }
  return routes;
}

export function extractRoutesFromDirectory(routesDir) {
  const routes = [];
  if (!existsSync(routesDir)) {
    return routes;
  }

  for (const entry of readdirSync(routesDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (!entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts")) continue;
    const fullPath = path.join(routesDir, entry.name);
    const source = readFileSync(fullPath, "utf8");
    routes.push(...extractRoutesFromSource(source, entry.name));
  }

  return routes;
}

export function extractOpenApiOperations(spec) {
  const operations = [];
  for (const [routePath, pathItem] of Object.entries(spec.paths ?? {})) {
    if (!pathItem || typeof pathItem !== "object") continue;
    for (const method of Object.keys(pathItem)) {
      const lower = method.toLowerCase();
      if (HTTP_METHODS.has(lower)) {
        operations.push({ method: lower, path: routePath });
      }
    }
  }
  return operations;
}

function routeKey(op) {
  return `${op.method.toUpperCase()} ${op.path}`;
}

export function compareSpecAndRoutes({ specOperations, codeRoutes, addedCodeRoutes = [], strict = false }) {
  const codeSet = new Set(codeRoutes.map(routeKey));
  const specSet = new Set(specOperations.map(routeKey));

  const staleInOpenApi = specOperations.filter((op) => !codeSet.has(routeKey(op)));
  const missingAddedInOpenApi = addedCodeRoutes.filter((op) => !specSet.has(routeKey(op)));
  const undocumentedAll = strict
    ? codeRoutes.filter((op) => !specSet.has(routeKey(op)))
    : [];

  return {
    staleInOpenApi,
    missingAddedInOpenApi,
    undocumentedAll,
  };
}

function gitChangedFiles(repoRoot, base, head) {
  const result = spawnSync("git", ["diff", "--name-only", base, head], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  if (result.status !== 0) {
    throw new Error(`git diff failed: ${result.stderr}`);
  }
  return (result.stdout ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function gitShowFile(repoRoot, rev, relPath) {
  const result = spawnSync("git", ["show", `${rev}:${relPath}`], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  if (result.status !== 0) {
    return null;
  }
  return result.stdout ?? "";
}

export function main(argv = process.argv.slice(2), io = { log: console.log, error: console.error }) {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(scriptDir, "..");
  const opts = parseArgs(argv);

  const openapiPath = path.join(repoRoot, "server", "src", "openapi.ts");
  const routesDir = path.join(repoRoot, "server", "src", "routes");

  const spec = loadOpenApiSpec(openapiPath);
  const refErrors = validateOpenApiRefs(spec);
  const specOperations = extractOpenApiOperations(spec);
  const codeRoutes = extractRoutesFromDirectory(routesDir);

  const addedCodeRoutes = [];
  if (opts.base && opts.head) {
    const changedFiles = gitChangedFiles(repoRoot, opts.base, opts.head).filter(
      (file) =>
        file.startsWith("server/src/routes/") &&
        file.endsWith(".ts") &&
        !file.endsWith(".test.ts"),
    );

    for (const relPath of changedFiles) {
      const baseSource = gitShowFile(repoRoot, opts.base, relPath) ?? "";
      const baseKeys = new Set(extractRoutesFromSource(baseSource, relPath).map(routeKey));
      const fullPath = path.join(repoRoot, relPath);
      if (!existsSync(fullPath)) continue;
      const headRoutes = extractRoutesFromSource(readFileSync(fullPath, "utf8"), relPath);
      for (const route of headRoutes) {
        if (!baseKeys.has(routeKey(route))) {
          addedCodeRoutes.push(route);
        }
      }
    }
  }

  const { staleInOpenApi, missingAddedInOpenApi, undocumentedAll } = compareSpecAndRoutes({
    specOperations,
    codeRoutes,
    addedCodeRoutes,
    strict: opts.strict,
  });

  if (
    refErrors.length === 0 &&
    staleInOpenApi.length === 0 &&
    missingAddedInOpenApi.length === 0 &&
    undocumentedAll.length === 0
  ) {
    io.log(
      `OpenAPI check passed (${specOperations.length} documented operations, ${codeRoutes.length} route handlers).`,
    );
    return 0;
  }

  for (const err of refErrors) {
    io.error(`::error file=server/src/openapi.ts::${err}`);
  }
  for (const op of staleInOpenApi) {
    io.error(
      `::error file=server/src/openapi.ts::Documented OpenAPI operation "${routeKey(op)}" no longer exists in server/src/routes/.`,
    );
  }
  for (const op of missingAddedInOpenApi) {
    io.error(
      `::error file=server/src/openapi.ts::New or renamed route "${routeKey(op)}" (${op.sourceFile}) must be documented in server/src/openapi.ts.`,
    );
  }
  for (const op of undocumentedAll) {
    io.error(
      `::error file=server/src/openapi.ts::Undocumented route "${routeKey(op)}" (${op.sourceFile}).`,
    );
  }

  return 1;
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
