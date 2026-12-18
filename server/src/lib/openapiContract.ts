import type { Express } from "express";

export type HttpMethod = "get" | "post" | "put" | "patch" | "delete" | "head" | "options";

export const OPENAPI_HTTP_METHODS = new Set<HttpMethod>([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "head",
  "options",
]);

export interface RouteEntry {
  method: HttpMethod;
  path: string;
}

export interface RouteDiff {
  missingFromOpenApi: RouteEntry[];
  missingFromExpress: RouteEntry[];
}

export interface ValidationResult {
  valid: boolean;
  errors: string[];
}

interface RouterLayerLike {
  route?: {
    path?: string | string[];
    methods?: Record<string, boolean>;
  };
  handle?: {
    stack?: RouterLayerLike[];
  };
  path?: string;
  slash?: boolean;
  regexp?: RegExp;
}

/**
 * Convert an Express route pattern (e.g. `/resources/:id/meta`) into an OpenAPI
 * path template (`/resources/{id}/meta`), normalizing slashes.
 */
export function expressPathToOpenApi(rawPath: string): string {
  const normalized = `/${rawPath}`.replace(/\/+/g, "/");
  const withoutTrailing = normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
  return withoutTrailing.replace(/:([A-Za-z0-9_]+)(\([^)]*\))?/g, "{$1}");
}

function joinPaths(prefix: string, child: string): string {
  const combined = `${prefix}/${child}`.replace(/\/+/g, "/");
  return combined.length > 1 ? combined.replace(/\/+$/, "") : "/";
}

function extractMountPrefix(layer: RouterLayerLike): string {
  if (layer.slash) return "";
  if (typeof layer.path === "string" && layer.path !== "/") {
    return layer.path;
  }
  return "";
}

function collectStackRoutes(
  stack: RouterLayerLike[] | undefined,
  prefix: string,
  out: RouteEntry[],
): void {
  if (!Array.isArray(stack)) return;

  for (const layer of stack) {
    if (layer.route && layer.route.path !== undefined) {
      const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
      const methods = layer.route.methods ?? {};
      for (const routePath of paths) {
        if (typeof routePath !== "string") continue;
        const fullPath = expressPathToOpenApi(joinPaths(prefix, routePath));
        for (const [methodRaw, enabled] of Object.entries(methods)) {
          if (!enabled) continue;
          const method = methodRaw.toLowerCase() as HttpMethod;
          if (OPENAPI_HTTP_METHODS.has(method)) {
            out.push({ method, path: fullPath });
          }
        }
      }
      continue;
    }

    if (layer.handle && Array.isArray(layer.handle.stack)) {
      const mount = extractMountPrefix(layer);
      collectStackRoutes(layer.handle.stack, joinPaths(prefix, mount), out);
    }
  }
}

function dedupeAndSortRoutes(routes: RouteEntry[]): RouteEntry[] {
  const seen = new Set<string>();
  const unique: RouteEntry[] = [];
  for (const r of routes) {
    const key = `${r.method.toUpperCase()} ${r.path}`;
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(r);
    }
  }
  return unique.sort((a, b) =>
    a.path === b.path ? a.method.localeCompare(b.method) : a.path.localeCompare(b.path),
  );
}

/**
 * Inspect registered Express router stacks (Express 5 `app.router.stack` and
 * Express 4 `app._router.stack` fallback) and return all declared HTTP routes.
 */
export function extractExpressRoutes(app: Express): RouteEntry[] {
  const appAny = app as unknown as {
    router?: { stack?: RouterLayerLike[] };
    _router?: { stack?: RouterLayerLike[] };
  };
  const rootStack = appAny.router?.stack ?? appAny._router?.stack;
  const routes: RouteEntry[] = [];
  collectStackRoutes(rootStack, "", routes);
  return dedupeAndSortRoutes(routes);
}

/**
 * Extract all `(method, path)` entries declared in an OpenAPI document.
 */
export function extractOpenApiRoutes(spec: Record<string, any>): RouteEntry[] {
  const routes: RouteEntry[] = [];
  const paths = spec.paths;
  if (!paths || typeof paths !== "object") return routes;

  for (const [pathKey, pathItem] of Object.entries<any>(paths)) {
    if (!pathItem || typeof pathItem !== "object") continue;
    for (const key of Object.keys(pathItem)) {
      const method = key.toLowerCase() as HttpMethod;
      if (OPENAPI_HTTP_METHODS.has(method)) {
        routes.push({ method, path: pathKey });
      }
    }
  }

  return dedupeAndSortRoutes(routes);
}

/**
 * Diff routes registered on an Express app against an OpenAPI document.
 */
export function diffRoutesWithOpenApi(app: Express, spec: Record<string, any>): RouteDiff {
  const expressRoutes = extractExpressRoutes(app);
  const openApiRoutes = extractOpenApiRoutes(spec);

  const keyOf = (r: RouteEntry) => `${r.method.toUpperCase()} ${r.path}`;
  const expressKeys = new Set(expressRoutes.map(keyOf));
  const openApiKeys = new Set(openApiRoutes.map(keyOf));

  return {
    missingFromOpenApi: expressRoutes.filter((r) => !openApiKeys.has(keyOf(r))),
    missingFromExpress: openApiRoutes.filter((r) => !expressKeys.has(keyOf(r))),
  };
}

/**
 * Resolve an internal JSON Pointer (`#/components/schemas/...`) against the root OpenAPI document.
 */
export function resolveJsonPointer(root: Record<string, any>, pointer: string): unknown {
  if (!pointer.startsWith("#/")) return undefined;
  const segments = pointer
    .slice(2)
    .split("/")
    .map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));

  let current: any = root;
  for (const seg of segments) {
    if (current === null || current === undefined || typeof current !== "object") {
      return undefined;
    }
    if (!(seg in current)) return undefined;
    current = current[seg];
  }
  return current;
}

function walkNode(
  node: unknown,
  path: string,
  visitor: (value: Record<string, any>, path: string) => void,
): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    node.forEach((item, idx) => walkNode(item, `${path}[${idx}]`, visitor));
    return;
  }
  const obj = node as Record<string, any>;
  visitor(obj, path);
  for (const [k, v] of Object.entries(obj)) {
    walkNode(v, `${path}.${k}`, visitor);
  }
}

/**
 * Strict OpenAPI 3.1.0 structural validator:
 * - Verifies `openapi: 3.1.x`, `info`, `paths`
 * - Ensures zero dangling `$ref` pointers across the entire document
 * - Rejects OpenAPI 3.0-only `nullable` keyword (3.1 uses `type: ["...", "null"]`)
 * - Verifies unique `operationId`s, non-empty `responses`, and declared `{param}` path parameters
 * - Verifies every `security` scheme references a defined entry in `components.securitySchemes`
 */
export function validateOpenApiDocument(spec: Record<string, any>): ValidationResult {
  const errors: string[] = [];

  if (typeof spec.openapi !== "string" || !/^3\.1\.\d+$/.test(spec.openapi)) {
    errors.push(`Expected openapi version 3.1.x, got "${String(spec.openapi)}"`);
  }

  if (!spec.info || typeof spec.info !== "object") {
    errors.push("Missing top-level info object");
  } else {
    if (typeof spec.info.title !== "string" || spec.info.title.length === 0) {
      errors.push("info.title must be a non-empty string");
    }
    if (typeof spec.info.version !== "string" || spec.info.version.length === 0) {
      errors.push("info.version must be a non-empty string");
    }
  }

  const securitySchemes = spec.components?.securitySchemes ?? {};

  // Walk entire document for $ref integrity and OpenAPI 3.1 compliance
  walkNode(spec, "$", (obj, nodePath) => {
    if ("$ref" in obj) {
      if (typeof obj.$ref !== "string" || !obj.$ref.startsWith("#/")) {
        errors.push(`Invalid $ref at ${nodePath}: "${String(obj.$ref)}"`);
      } else {
        const target = resolveJsonPointer(spec, obj.$ref);
        if (target === undefined) {
          errors.push(`Dangling $ref at ${nodePath}: "${obj.$ref}" does not exist`);
        }
      }
    }

    if ("nullable" in obj) {
      errors.push(
        `OpenAPI 3.0 "nullable" keyword found at ${nodePath}; use JSON Schema 2020-12 type array (e.g. ["string", "null"])`,
      );
    }
  });

  if (!spec.paths || typeof spec.paths !== "object" || Object.keys(spec.paths).length === 0) {
    errors.push("paths must be a non-empty object");
    return { valid: errors.length === 0, errors };
  }

  const seenOperationIds = new Set<string>();

  for (const [pathKey, pathItem] of Object.entries<any>(spec.paths)) {
    if (!pathKey.startsWith("/")) {
      errors.push(`Path key "${pathKey}" must start with "/"`);
    }
    if (!pathItem || typeof pathItem !== "object") {
      errors.push(`Path item for "${pathKey}" must be an object`);
      continue;
    }

    const templateParams = Array.from(pathKey.matchAll(/\{([^}]+)\}/g)).map((m) => m[1]!);
    const sharedParams: any[] = Array.isArray(pathItem.parameters) ? pathItem.parameters : [];

    for (const [key, op] of Object.entries<any>(pathItem)) {
      if (!OPENAPI_HTTP_METHODS.has(key.toLowerCase() as HttpMethod)) continue;
      const opLabel = `${key.toUpperCase()} ${pathKey}`;

      if (!op || typeof op !== "object") {
        errors.push(`${opLabel}: operation must be an object`);
        continue;
      }

      if (typeof op.operationId !== "string" || op.operationId.length === 0) {
        errors.push(`${opLabel}: missing operationId`);
      } else if (seenOperationIds.has(op.operationId)) {
        errors.push(`${opLabel}: duplicate operationId "${op.operationId}"`);
      } else {
        seenOperationIds.add(op.operationId);
      }

      if (
        !op.responses ||
        typeof op.responses !== "object" ||
        Object.keys(op.responses).length === 0
      ) {
        errors.push(`${opLabel}: must declare at least one response`);
      }

      // Check path parameters declared
      const opParams: any[] = [
        ...sharedParams,
        ...(Array.isArray(op.parameters) ? op.parameters : []),
      ];
      for (const paramName of templateParams) {
        const declared = opParams.find((p) => p?.in === "path" && p?.name === paramName);
        if (!declared) {
          errors.push(`${opLabel}: path parameter "{${paramName}}" is not declared in parameters`);
        } else if (declared.required !== true) {
          errors.push(`${opLabel}: path parameter "${paramName}" must have required: true`);
        }
      }

      // Check security references
      if (Array.isArray(op.security)) {
        for (const reqObj of op.security) {
          if (!reqObj || typeof reqObj !== "object") continue;
          for (const schemeName of Object.keys(reqObj)) {
            if (!(schemeName in securitySchemes)) {
              errors.push(`${opLabel}: references undefined security scheme "${schemeName}"`);
            }
          }
        }
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

function matchesSingleType(value: unknown, expectedType: string): boolean {
  switch (expectedType) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
    default:
      return false;
  }
}

function validateFormat(value: string, format: string): boolean {
  switch (format) {
    case "date-time":
      return !Number.isNaN(Date.parse(value));
    case "email":
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
    case "uri":
      try {
        new URL(value);
        return true;
      } catch {
        return false;
      }
    default:
      return true;
  }
}

/**
 * Validate a JSON value against an OpenAPI 3.1 / JSON Schema 2020-12 schema object.
 */
export function validateAgainstSchema(
  value: unknown,
  rawSchema: Record<string, any>,
  rootSpec: Record<string, any>,
  path = "$",
  visitedRefs: Set<string> = new Set(),
): ValidationResult {
  const errors: string[] = [];

  if (!rawSchema || typeof rawSchema !== "object") {
    return { valid: true, errors };
  }

  const schema = rawSchema;
  if (typeof schema.$ref === "string") {
    if (visitedRefs.has(schema.$ref)) {
      return { valid: true, errors };
    }
    const resolved = resolveJsonPointer(rootSpec, schema.$ref);
    if (!resolved || typeof resolved !== "object") {
      return { valid: false, errors: [`${path}: unresolvable $ref "${schema.$ref}"`] };
    }
    const nextVisited = new Set(visitedRefs);
    nextVisited.add(schema.$ref);
    return validateAgainstSchema(
      value,
      resolved as Record<string, any>,
      rootSpec,
      path,
      nextVisited,
    );
  }

  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) {
      const subRes = validateAgainstSchema(value, sub, rootSpec, path, visitedRefs);
      errors.push(...subRes.errors);
    }
  }

  if (Array.isArray(schema.anyOf)) {
    const anyPassed = schema.anyOf.some(
      (sub: any) => validateAgainstSchema(value, sub, rootSpec, path, visitedRefs).valid,
    );
    if (!anyPassed) {
      errors.push(`${path}: value does not match any schema in anyOf`);
    }
  }

  if (Array.isArray(schema.oneOf)) {
    const matched = schema.oneOf.filter(
      (sub: any) => validateAgainstSchema(value, sub, rootSpec, path, visitedRefs).valid,
    ).length;
    if (matched !== 1) {
      errors.push(`${path}: value matched ${matched} schemas in oneOf (expected 1)`);
    }
  }

  if (schema.type !== undefined) {
    const allowedTypes = Array.isArray(schema.type) ? schema.type : [schema.type];
    const typeOk = allowedTypes.some((t: string) => matchesSingleType(value, t));
    if (!typeOk) {
      errors.push(
        `${path}: expected type ${allowedTypes.join(" | ")}, got ${value === null ? "null" : Array.isArray(value) ? "array" : typeof value}`,
      );
      return { valid: false, errors };
    }
  }

  if (Array.isArray(schema.enum)) {
    if (!schema.enum.includes(value)) {
      errors.push(
        `${path}: value ${JSON.stringify(value)} not in enum ${JSON.stringify(schema.enum)}`,
      );
    }
  }

  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      errors.push(`${path}: string length ${value.length} < minLength ${schema.minLength}`);
    }
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern).test(value)) {
      errors.push(`${path}: string "${value}" does not match pattern ${schema.pattern}`);
    }
    if (typeof schema.format === "string" && !validateFormat(value, schema.format)) {
      errors.push(`${path}: string "${value}" does not match format "${schema.format}"`);
    }
  }

  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      errors.push(`${path}: number ${value} < minimum ${schema.minimum}`);
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      errors.push(`${path}: number ${value} > maximum ${schema.maximum}`);
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      errors.push(`${path}: array length ${value.length} < minItems ${schema.minItems}`);
    }
    if (schema.items && typeof schema.items === "object") {
      value.forEach((item, index) => {
        const itemRes = validateAgainstSchema(
          item,
          schema.items,
          rootSpec,
          `${path}[${index}]`,
          visitedRefs,
        );
        errors.push(...itemRes.errors);
      });
    }
  }

  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(schema.required)) {
      for (const reqProp of schema.required) {
        if (!(reqProp in obj) || obj[reqProp] === undefined) {
          errors.push(`${path}: missing required property "${reqProp}"`);
        }
      }
    }
    if (schema.properties && typeof schema.properties === "object") {
      for (const [propName, propSchema] of Object.entries<any>(schema.properties)) {
        if (propName in obj && obj[propName] !== undefined) {
          const propRes = validateAgainstSchema(
            obj[propName],
            propSchema,
            rootSpec,
            `${path}.${propName}`,
            visitedRefs,
          );
          errors.push(...propRes.errors);
        }
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Look up the JSON response schema for a given OpenAPI path, method, and HTTP status code.
 */
export function getResponseJsonSchema(
  spec: Record<string, any>,
  openApiPath: string,
  method: HttpMethod,
  statusCode: number,
): Record<string, any> | undefined {
  const op = spec.paths?.[openApiPath]?.[method];
  const response = op?.responses?.[String(statusCode)];
  return response?.content?.["application/json"]?.schema;
}
