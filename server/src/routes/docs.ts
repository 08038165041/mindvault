import { Router, type Router as RouterType } from "express";
import { openApiSpec } from "../openapi.js";

const router: RouterType = Router();

export const SWAGGER_UI_VERSION = "5.18.2";
export const SWAGGER_UI_CSS_URL = `https://unpkg.com/swagger-ui-dist@${SWAGGER_UI_VERSION}/swagger-ui.css`;
export const SWAGGER_UI_CSS_INTEGRITY =
  "sha384-rcbEi6xgdPk0iWkAQzT2F3FeBJXdG+ydrawGlfHAFIZG7wU6aKbQaRewysYpmrlW";
export const SWAGGER_UI_BUNDLE_URL = `https://unpkg.com/swagger-ui-dist@${SWAGGER_UI_VERSION}/swagger-ui-bundle.js`;
export const SWAGGER_UI_BUNDLE_INTEGRITY =
  "sha384-NXtFPpN61oWCuN4D42K6Zd5Rt2+uxeIT36R7kpXBuY9tLnZorzrJ4ykpqwJfgjpZ";

const SWAGGER_INIT_SCRIPT = `window.addEventListener("DOMContentLoaded", function () {
  SwaggerUIBundle({
    url: "/openapi.json",
    dom_id: "#swagger-ui",
    presets: [SwaggerUIBundle.presets.apis, SwaggerUIBundle.SwaggerUIStandalonePreset],
    layout: "BaseLayout",
    deepLinking: true,
    tryItOutEnabled: true,
  });
});
`;

/**
 * GET /openapi.json — machine-readable OpenAPI 3.0 spec
 */
router.get("/openapi.json", (_req, res) => {
  res.setHeader("Cache-Control", "public, max-age=300");
  res.json(openApiSpec);
});

/**
 * GET /docs/swagger-init.js — externalized Swagger UI bootstrap script so /docs
 * does not need 'unsafe-inline' in script-src.
 */
router.get("/docs/swagger-init.js", (_req, res) => {
  res.setHeader("Content-Type", "application/javascript; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=300");
  res.send(SWAGGER_INIT_SCRIPT);
});

/**
 * GET /docs — Swagger UI with pinned CDN version and Subresource Integrity (SRI)
 */
router.get("/docs", (_req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>MindVault API Docs</title>
  <link
    rel="stylesheet"
    href="${SWAGGER_UI_CSS_URL}"
    integrity="${SWAGGER_UI_CSS_INTEGRITY}"
    crossorigin="anonymous"
    referrerpolicy="no-referrer"
  />
</head>
<body>
  <div id="swagger-ui"></div>
  <script
    src="${SWAGGER_UI_BUNDLE_URL}"
    integrity="${SWAGGER_UI_BUNDLE_INTEGRITY}"
    crossorigin="anonymous"
    referrerpolicy="no-referrer"
  ></script>
  <script src="/docs/swagger-init.js" defer></script>
</body>
</html>`);
});

export default router;
