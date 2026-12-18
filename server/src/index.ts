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
import {
  startReceiptReconciliationJob,
  stopReceiptReconciliationJob,
} from "./services/reconciliationService.js";
import { verifyDatabaseSchema } from "./db/schemaCheck.js";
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
  startReceiptReconciliationJob({
    intervalMs: config.RECONCILIATION_INTERVAL_MS,
    windowHours: config.RECONCILIATION_WINDOW_HOURS,
    rpcConcurrency: config.RECONCILIATION_RPC_CONCURRENCY,
  });

  // Startup database schema-drift verification (#366)
  void verifyDatabaseSchema().then((schemaStatus) => {
    if (!schemaStatus.aligned) {
      rootLogger.error(
        {
          event: "startup_schema_drift",
          reason: schemaStatus.reason,
          missingTables: schemaStatus.missingTables,
          missingColumns: schemaStatus.missingColumns,
          missingEnums: schemaStatus.missingEnums,
          missingEnumValues: schemaStatus.missingEnumValues,
          pendingMigrations: schemaStatus.pendingMigrations,
          error: schemaStatus.error,
        },
        "database schema drift detected at startup",
      );
      if (config.FAIL_ON_SCHEMA_DRIFT) {
        process.exit(1);
      }
    }
  });
});

let shuttingDown = false;

async function gracefulShutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;

  stopRetryPendingWorker();
  stopEventListener();
  stopReceiptReconciliationJob();
  stopPoolMetrics();

  // Stop passing readiness checks so load balancers drain us before we close.
  beginShutdown();
  rootLogger.info(
    { event: "shutdown_start", signal, inFlight: inFlightCount() },
    "graceful shutdown started",
  );

  // Stop accepting new connections; existing ones keep being served.
  server.close();

  // Wait for in-flight requests to finish, bounded by the configured grace period.
  let timedOut = false;
  let drainTimer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<void>((resolve) => {
    drainTimer = setTimeout(() => {
      timedOut = true;
      resolve();
    }, config.GRACEFUL_SHUTDOWN_TIMEOUT_MS);
  });

  await Promise.race([whenDrained(), deadline]);
  clearTimeout(drainTimer!);

  if (timedOut && inFlightCount() > 0) {
    rootLogger.warn(
      { event: "shutdown_drain_timeout", inFlight: inFlightCount() },
      "drain timed out with requests still in flight; forcing close",
    );
  }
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
