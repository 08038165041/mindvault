import express, { type Express, type Request, type Response, type NextFunction } from "express";
import compression from "compression";
import { config } from "./config.js";
import { CorsOriginError, corsMiddleware } from "./cors.js";
import { securityHeaders } from "./middleware/security.js";
import { getLogger } from "./lib/logger.js";
import { requestContextMiddleware } from "./middleware/requestContext.js";
import { inFlightMiddleware } from "./middleware/inFlight.js";
import { requestTimeout } from "./middleware/timeout.js";
import { requestDurationMiddleware } from "./middleware/requestDuration.js";
import { captureServerException } from "./lib/sentry.js";
import healthRouter from "./routes/health.js";
import publisherRouter from "./routes/publishers.js";
import webhookRouter from "./routes/webhooks.js";
import registryRouter from "./routes/registry.js";
import resourceRouter from "./routes/resources.js";
import verifyRouter from "./routes/verify.js";
import paymentsRouter from "./routes/payments.js";
import docsRouter from "./routes/docs.js";
import metricsRouter from "./routes/metrics.js";
import adminRouter from "./routes/admin.js";

export function createApp(): Express {
  const app = express();

  app.use(securityHeaders());
  app.use(
    compression({
      filter: (req, res) => {
        // Never compress byte-range or streaming file downloads — compression
        // alters Content-Length and breaks HTTP 206 Partial Content resume.
        if (req.headers.range || res.getHeader("Accept-Ranges") || res.statusCode === 206) {
          return false;
        }
        return compression.filter(req, res);
      },
    }),
  );
  app.use(corsMiddleware());
  app.use(requestContextMiddleware);
  app.use(inFlightMiddleware);
  app.use(
    express.json({
      limit: config.MAX_JSON_BODY_SIZE,
      verify: (req, _res, buf) => {
        (req as Request).rawBody = Buffer.from(buf);
      },
    }),
  );
  app.use(requestTimeout(config.REQUEST_TIMEOUT_MS));
  app.use(requestDurationMiddleware);

  // Routes
  app.use(healthRouter);
  app.use(publisherRouter);
  app.use(webhookRouter);
  app.use(registryRouter);
  app.use(resourceRouter);
  app.use(verifyRouter);
  app.use(paymentsRouter);
  app.use(metricsRouter);
  app.use(adminRouter);

  // OpenAPI spec + Swagger UI (all envs; UI is CDN-based, no extra package needed)
  app.use(docsRouter);

  // Global error handler
  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof CorsOriginError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    getLogger().error({ err, event: "unhandled_error" }, "unhandled error");
    captureServerException(err);
    res.status(500).json({ error: "Internal server error" });
  });

  return app;
}
