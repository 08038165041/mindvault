import helmet from "helmet";
import type { NextFunction, Request, RequestHandler, Response } from "express";

// Swagger UI (mounted at /docs) loads pinned assets with SRI from unpkg and
// bootstraps via /docs/swagger-init.js (no inline script required).
export const SWAGGER_CDN = "https://unpkg.com";

const sharedHelmetOptions = {
  // Enforce strict referrer privacy, clickjacking protection, and MIME sniffing protection.
  referrerPolicy: { policy: "no-referrer" as const },
  xContentTypeOptions: true,
  xFrameOptions: { action: "deny" as const },
  // The API serves JSON and downloadable resources to third-party clients;
  // a strict same-origin embedder policy would break those cross-origin reads.
  crossOriginEmbedderPolicy: false,
  // Allow Swagger assets and resource downloads to be consumed cross-origin.
  crossOriginResourcePolicy: { policy: "cross-origin" as const },
};

/**
 * Strict Content-Security-Policy for API / JSON endpoints (no CDN, no inline scripts/styles).
 */
export function apiSecurityHeaders(): RequestHandler {
  return helmet({
    ...sharedHelmetOptions,
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'none'"],
        scriptSrc: ["'none'"],
        styleSrc: ["'none'"],
        imgSrc: ["'none'"],
        connectSrc: ["'none'"],
        fontSrc: ["'none'"],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'none'"],
      },
    },
  });
}

/**
 * Scoped Content-Security-Policy exclusively for the Swagger UI /docs routes.
 * Externalizes initialization to /docs/swagger-init.js so script-src never permits 'unsafe-inline'.
 */
export function docsSecurityHeaders(): RequestHandler {
  return helmet({
    ...sharedHelmetOptions,
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", SWAGGER_CDN],
        // Swagger UI injects runtime styles and loads its stylesheet from unpkg.
        styleSrc: ["'self'", "'unsafe-inline'", SWAGGER_CDN],
        // Swagger UI renders icons as data: URIs.
        imgSrc: ["'self'", "data:", SWAGGER_CDN],
        // The UI fetches /openapi.json from the same origin.
        connectSrc: ["'self'"],
        fontSrc: ["'self'", "data:", SWAGGER_CDN],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'none'"],
      },
    },
  });
}

function isDocsPath(pathname: string): boolean {
  return pathname === "/docs" || pathname.startsWith("/docs/");
}

/**
 * Route-aware security headers middleware (issues #279, #364).
 * Applies a strict API CSP to all API responses and a scoped Swagger CSP only to /docs.
 */
export function securityHeaders(): RequestHandler {
  const apiMiddleware = apiSecurityHeaders();
  const docsMiddleware = docsSecurityHeaders();

  return (req: Request, res: Response, next: NextFunction) => {
    if (isDocsPath(req.path)) {
      docsMiddleware(req, res, next);
      return;
    }
    apiMiddleware(req, res, next);
  };
}
