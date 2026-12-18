import { describe, it, expect } from "vitest";
import express from "express";
import request from "supertest";
import { securityHeaders, SWAGGER_CDN } from "./security.js";
import docsRouter, {
  SWAGGER_UI_BUNDLE_INTEGRITY,
  SWAGGER_UI_BUNDLE_URL,
  SWAGGER_UI_CSS_INTEGRITY,
  SWAGGER_UI_CSS_URL,
} from "../routes/docs.js";

function makeApp() {
  const app = express();
  app.use(securityHeaders());
  app.get("/json", (_req, res) => res.json({ ok: true }));
  app.use(docsRouter);
  return app;
}

describe("securityHeaders", () => {
  it("sets strict security headers and locked-down CSP on API JSON responses", async () => {
    const res = await request(makeApp()).get("/json");
    const csp = res.headers["content-security-policy"];

    expect(res.status).toBe(200);
    expect(csp).toBeDefined();
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).not.toContain(SWAGGER_CDN);
    expect(csp).not.toContain("'unsafe-inline'");

    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-frame-options"]).toBe("DENY");
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
    // Helmet sets HSTS so production deployments are forced onto HTTPS.
    expect(res.headers["strict-transport-security"]).toContain("max-age=");
  });

  it("emits a scoped CSP on /docs that allows pinned Swagger CDN assets without inline scripts", async () => {
    const res = await request(makeApp()).get("/docs");
    const csp = res.headers["content-security-policy"];

    expect(res.status).toBe(200);
    expect(csp).toContain(`script-src 'self' ${SWAGGER_CDN}`);
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    expect(csp).toContain(`style-src 'self' 'unsafe-inline' ${SWAGGER_CDN}`);
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain(`img-src 'self' data: ${SWAGGER_CDN}`);
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("serves Swagger UI with SRI integrity hashes, crossorigin attributes, and external init script", async () => {
    const app = makeApp();
    const htmlRes = await request(app).get("/docs");

    expect(htmlRes.status).toBe(200);
    expect(htmlRes.text).toContain(`href="${SWAGGER_UI_CSS_URL}"`);
    expect(htmlRes.text).toContain(`integrity="${SWAGGER_UI_CSS_INTEGRITY}"`);
    expect(htmlRes.text).toContain(`src="${SWAGGER_UI_BUNDLE_URL}"`);
    expect(htmlRes.text).toContain(`integrity="${SWAGGER_UI_BUNDLE_INTEGRITY}"`);
    expect(htmlRes.text).toContain('crossorigin="anonymous"');
    expect(htmlRes.text).toContain('src="/docs/swagger-init.js"');
    expect(htmlRes.text).not.toContain("SwaggerUIBundle({");

    const initRes = await request(app).get("/docs/swagger-init.js");
    expect(initRes.status).toBe(200);
    expect(initRes.headers["content-type"]).toContain("application/javascript");
    expect(initRes.text).toContain("SwaggerUIBundle(");
    expect(initRes.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("applies nosniff and no-referrer consistently across API and docs responses", async () => {
    const app = makeApp();
    const [json, docs] = await Promise.all([request(app).get("/json"), request(app).get("/docs")]);

    expect(json.headers["x-content-type-options"]).toBe("nosniff");
    expect(docs.headers["x-content-type-options"]).toBe("nosniff");
    expect(json.headers["referrer-policy"]).toBe("no-referrer");
    expect(docs.headers["referrer-policy"]).toBe("no-referrer");
  });
});
