import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  compareSpecAndRoutes,
  extractOpenApiOperations,
  extractRoutesFromDirectory,
  extractRoutesFromSource,
  loadOpenApiSpec,
  main,
  normalizeExpressPath,
  validateOpenApiRefs,
} from "./check-openapi-drift.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("check-openapi-drift script (#459)", () => {
  it("loads server/src/openapi.ts with valid internal $refs and zero stale operations", () => {
    const spec = loadOpenApiSpec(path.join(repoRoot, "server", "src", "openapi.ts"));
    const refErrors = validateOpenApiRefs(spec);
    assert.deepEqual(refErrors, []);

    const specOperations = extractOpenApiOperations(spec);
    const codeRoutes = extractRoutesFromDirectory(path.join(repoRoot, "server", "src", "routes"));

    const result = compareSpecAndRoutes({ specOperations, codeRoutes });
    assert.deepEqual(result.staleInOpenApi, []);
    assert.deepEqual(result.missingAddedInOpenApi, []);
  });

  it("normalizes Express :param syntax to OpenAPI {param} syntax", () => {
    assert.equal(normalizeExpressPath("/resources/:id/price"), "/resources/{id}/price");
    assert.equal(
      normalizeExpressPath("/publishers/:pubId/items/:itemId"),
      "/publishers/{pubId}/items/{itemId}",
    );
  });

  it("extracts multiline and single-line router definitions", () => {
    const routes = extractRoutesFromSource(
      `
      router.get("/health", handler);
      router.post(
        "/resources/:id/register",
        auth,
        handler
      );
      router.delete("/resources/:id", handler);
      `,
      "sample.ts",
    );

    assert.deepEqual(routes, [
      { method: "get", path: "/health", sourceFile: "sample.ts" },
      { method: "post", path: "/resources/{id}/register", sourceFile: "sample.ts" },
      { method: "delete", path: "/resources/{id}", sourceFile: "sample.ts" },
    ]);
  });

  it("detects stale OpenAPI operations and undocumented newly added routes", () => {
    const result = compareSpecAndRoutes({
      specOperations: [
        { method: "get", path: "/health" },
        { method: "get", path: "/removed-endpoint" },
      ],
      codeRoutes: [
        { method: "get", path: "/health", sourceFile: "health.ts" },
        { method: "post", path: "/new-endpoint", sourceFile: "new.ts" },
      ],
      addedCodeRoutes: [{ method: "post", path: "/new-endpoint", sourceFile: "new.ts" }],
    });

    assert.deepEqual(result.staleInOpenApi, [{ method: "get", path: "/removed-endpoint" }]);
    assert.deepEqual(result.missingAddedInOpenApi, [
      { method: "post", path: "/new-endpoint", sourceFile: "new.ts" },
    ]);
  });

  it("reports broken $ref pointers in OpenAPI schema", () => {
    const refErrors = validateOpenApiRefs({
      components: { schemas: { Ok: { type: "object" } }, securitySchemes: {} },
      paths: {
        "/x": {
          get: {
            responses: {
              200: {
                content: {
                  "application/json": {
                    schema: { $ref: "#/components/schemas/MissingSchema" },
                  },
                },
              },
            },
          },
        },
      },
    });

    assert.equal(refErrors.length, 1);
    assert.match(refErrors[0], /MissingSchema/);
  });

  it("returns 0 from main() against current repository state", () => {
    const logs = [];
    const errors = [];
    const exitCode = main([], {
      log: (msg) => logs.push(msg),
      error: (msg) => errors.push(msg),
    });
    assert.equal(exitCode, 0);
    assert.deepEqual(errors, []);
    assert.ok(logs.some((line) => line.includes("OpenAPI check passed")));
  });
});
