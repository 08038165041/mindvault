import { createHash } from "node:crypto";
import { Router, type Router as RouterType } from "express";
import { openApiSpec } from "../openapi.js";

const router: RouterType = Router();

const serializedSpec = JSON.stringify(openApiSpec);
export const openApiSpecEtag = `"${createHash("sha256").update(serializedSpec).digest("hex").slice(0, 16)}"`;

function etagMatches(ifNoneMatch: string | undefined, currentEtag: string): boolean {
  if (!ifNoneMatch) return false;
  if (ifNoneMatch.trim() === "*") return true;
  const normalizedTarget = currentEtag.replace(/^W\//, "");
  return ifNoneMatch
    .split(",")
    .map((part) => part.trim().replace(/^W\//, ""))
    .some((candidate) => candidate === normalizedTarget);
}

/**
 * GET /openapi.json — machine-readable OpenAPI 3.1.0 spec with ETag caching (#362)
 */
router.get("/openapi.json", (req, res) => {
  res.setHeader("Cache-Control", "public, max-age=300");
  res.setHeader("ETag", openApiSpecEtag);

  if (etagMatches(req.headers["if-none-match"], openApiSpecEtag)) {
    res.status(304).end();
    return;
  }

  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.send(serializedSpec);
});

/**
 * GET /docs — Swagger UI (uses the official Swagger UI CDN so no extra npm package is required)
 */
router.get("/docs", (_req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>MindVault API Docs</title>
  <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css" />
</head>
<body>
  <div id="swagger-ui"></div>
  <script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
  <script>
    SwaggerUIBundle({
      url: "/openapi.json",
      dom_id: "#swagger-ui",
      presets: [SwaggerUIBundle.presets.apis, SwaggerUIBundle.SwaggerUIStandalonePreset],
      layout: "BaseLayout",
      deepLinking: true,
      tryItOutEnabled: true,
    });
  </script>
</body>
</html>`);
});

export default router;
