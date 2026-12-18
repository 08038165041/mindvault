import type { Server } from "node:http";

// Process lifecycle state for graceful shutdown (issues #112, #363).
//
// Tracks whether the server is still accepting work and how many requests are
// currently in flight, so a SIGTERM/SIGINT handler can flip readiness to 503,
// close idle keep-alive sockets immediately, stop and await background workers,
// drain in-flight HTTP requests within a bounded deadline, and only then close
// the Postgres connection pool.
//
// Module-level singleton: there is exactly one process lifecycle.

let acceptingConnections = true;
let inFlight = 0;
// Resolvers waiting for the in-flight count to reach zero.
let drainWaiters: Array<() => void> = [];

/** True until beginShutdown() is called. */
export function isAccepting(): boolean {
  return acceptingConnections;
}

/** Flip into shutting-down mode. Idempotent. */
export function beginShutdown(): void {
  acceptingConnections = false;
}

export function incInFlight(): void {
  inFlight += 1;
}

export function decInFlight(): void {
  inFlight = Math.max(0, inFlight - 1);
  if (inFlight === 0 && drainWaiters.length > 0) {
    const waiters = drainWaiters;
    drainWaiters = [];
    for (const resolve of waiters) resolve();
  }
}

export function inFlightCount(): number {
  return inFlight;
}

/** Resolves once there are no in-flight requests. Resolves immediately if already idle. */
export function whenDrained(): Promise<void> {
  if (inFlight === 0) return Promise.resolve();
  return new Promise((resolve) => {
    drainWaiters.push(resolve);
  });
}

export interface GracefulShutdownWorker {
  name: string;
  stop: () => void | Promise<void>;
}

export interface GracefulShutdownLogger {
  info: (obj: Record<string, unknown>, msg?: string) => void;
  warn: (obj: Record<string, unknown>, msg?: string) => void;
  error: (obj: Record<string, unknown>, msg?: string) => void;
}

export interface GracefulShutdownOptions {
  signal: string;
  server: Server;
  timeoutMs: number;
  workers?: GracefulShutdownWorker[];
  closeResources?: () => Promise<void>;
  logger?: GracefulShutdownLogger;
}

export interface GracefulShutdownResult {
  signal: string;
  forced: boolean;
  timedOut: boolean;
  remainingInFlight: number;
  workerErrors: string[];
}

/**
 * Deterministic, ordered graceful shutdown sequence (#363):
 * 1. Flip readiness probes to 503 immediately via `beginShutdown()`.
 * 2. Stop accepting new TCP connections (`server.close()`) and close already-idle
 *    keep-alive sockets (`server.closeIdleConnections()`).
 * 3. Stop worker timers and begin awaiting any active worker ticks.
 * 4. Wait for all in-flight HTTP requests, active worker ticks, and `server.close()`
 *    (closing sockets that become idle once in-flight requests finish), bounded by `timeoutMs`.
 * 5. Force-close any straggler sockets via `server.closeAllConnections()` if `timeoutMs` expires.
 * 6. Close external resources (rate-limit store, Postgres pool) only after requests & workers drain.
 */
export async function executeGracefulShutdown(
  options: GracefulShutdownOptions,
): Promise<GracefulShutdownResult> {
  const { signal, server, timeoutMs, workers = [], closeResources, logger } = options;

  // 1. Stop passing readiness checks immediately so load balancers stop routing traffic.
  beginShutdown();
  logger?.info(
    { event: "shutdown_start", signal, inFlight: inFlightCount(), timeoutMs },
    "graceful shutdown started",
  );

  // 2. Stop accepting new connections and immediately drop idle keep-alive sockets.
  const serverClosed = new Promise<void>((resolve) => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.close(() => resolve());
  });
  server.closeIdleConnections?.();

  // 3. Stop worker timers and collect promises for any in-flight worker ticks.
  const workerErrors: string[] = [];
  const workersDrained = Promise.all(
    workers.map(async (worker) => {
      try {
        await worker.stop();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        workerErrors.push(`${worker.name}: ${message}`);
        logger?.error(
          { event: "shutdown_worker_error", worker: worker.name, err },
          "background worker failed during shutdown",
        );
      }
    }),
  ).then(() => undefined);

  // 4. Wait for in-flight HTTP requests to finish, drop their now-idle sockets,
  //    wait for the HTTP server to finish closing, and wait for workers to drain.
  const requestsAndServerDrained = whenDrained().then(() => {
    server.closeIdleConnections?.();
    const immediate = setImmediate(() => {
      server.closeIdleConnections?.();
    });
    return serverClosed.finally(() => clearImmediate(immediate));
  });

  const allDrained = Promise.all([requestsAndServerDrained, workersDrained]).then(() => undefined);

  let timedOut = false;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    drainTimer = setTimeout(() => {
      timedOut = true;
      resolve();
    }, timeoutMs);
    drainTimer.unref?.();
  });

  await Promise.race([allDrained, deadline]);
  if (drainTimer) clearTimeout(drainTimer);

  // 5. Force-close any straggling connections if the drain deadline elapsed.
  if (timedOut) {
    logger?.warn(
      { event: "shutdown_drain_timeout", signal, inFlight: inFlightCount(), timeoutMs },
      "shutdown drain timed out; force-closing remaining connections",
    );
    server.closeAllConnections?.();
    await Promise.race([
      serverClosed,
      new Promise<void>((resolve) => {
        const settleTimer = setTimeout(resolve, 100);
        settleTimer.unref?.();
      }),
    ]);
  }

  // 6. Close Postgres pool and stores only after all requests and workers have drained.
  if (closeResources) {
    await closeResources();
  }

  const remainingInFlight = inFlightCount();
  const forced = timedOut;

  logger?.info(
    { event: "shutdown_complete", signal, forced, remainingInFlight },
    "graceful shutdown complete",
  );

  return {
    signal,
    forced,
    timedOut,
    remainingInFlight,
    workerErrors,
  };
}

/** Test helper — reset all lifecycle state between cases. */
export function __resetLifecycle(): void {
  acceptingConnections = true;
  inFlight = 0;
  drainWaiters = [];
}
