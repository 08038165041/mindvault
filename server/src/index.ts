// Must load before anything else so HTTP/Express/fetch instrumentation can
// patch those modules before they're used (#307). A `node --import` preload
// (see package.json) would guarantee strict ordering; this is the pragmatic
// version for a `tsx`-run dev/prod entrypoint.
import "./tracing.js";
import type { Server } from "node:http";
import { config } from "./config.js";
import { initSentry, captureServerException } from "./lib/sentry.js";
import { createApp } from "./app.js";
import { rootLogger } from "./lib/logger.js";
import { executeGracefulShutdown } from "./lib/lifecycle.js";
import { pgClient, startPoolMetrics, stopPoolMetrics } from "./db/client.js";
import { startRetryPendingWorker, stopRetryPendingWorker } from "./workers/retryPendingWorker.js";
import { startEventListener, stopEventListener } from "./workers/eventListener.js";
import { closeRateLimitStore } from "./lib/rateLimit/index.js";
import { stopWebhookEngine } from "./services/webhookService.js";

initSentry();

const app = createApp();

const server: Server = app.listen(config.PORT, () => {
  rootLogger.info(
    {
      event: "server_start",
      port: config.PORT,
      network: config.NETWORK,
      healthUrl: `http://localhost:${config.PORT}/health`,
    },
    "MindVault server started",
  );

  startRetryPendingWorker();
  startEventListener();
  startPoolMetrics();
});

let shuttingDown = false;

async function gracefulShutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;

  const timeoutMs = config.SHUTDOWN_TIMEOUT_MS ?? config.GRACEFUL_SHUTDOWN_TIMEOUT_MS;

  try {
    const result = await executeGracefulShutdown({
      signal,
      server,
      timeoutMs,
      logger: rootLogger,
      workers: [
        { name: "retryPendingWorker", stop: stopRetryPendingWorker },
        { name: "eventListener", stop: stopEventListener },
        { name: "poolMetrics", stop: stopPoolMetrics },
        { name: "webhookEngine", stop: stopWebhookEngine },
      ],
      closeResources: async () => {
        await closeRateLimitStore();
        await pgClient.end({ timeout: 5 });
      },
    });

    process.exit(result.forced ? 1 : 0);
  } catch (err) {
    rootLogger.error({ event: "shutdown_error", err }, "error closing resources during shutdown");
    process.exit(1);
  }
}

process.on("SIGTERM", () => void gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => void gracefulShutdown("SIGINT"));

process.on("unhandledRejection", (reason) => {
  rootLogger.error({ event: "unhandled_rejection", reason }, "unhandled promise rejection");
  captureServerException(reason instanceof Error ? reason : new Error(String(reason)));
});

process.on("uncaughtException", (err) => {
  rootLogger.error({ event: "uncaught_exception", err }, "uncaught exception");
  captureServerException(err);
});
