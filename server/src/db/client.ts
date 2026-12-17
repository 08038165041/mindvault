import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { config } from "../config.js";
import { rootLogger } from "../lib/logger.js";
import { updateDbPoolMetrics } from "../lib/metrics.js";
import * as schema from "./schema.js";

const POOL_WARN_THRESHOLD = 5;

const seenConnections = new Set<number>();

export interface PoolStats {
  total: number;
  idle: number;
  waiting: number;
  max: number;
}

type PostgresInternals = {
  options?: { max?: number };
  connections?: Array<{ query?: unknown; reserved?: boolean }>;
  queries?: { length?: number };
};

/**
 * Derive current pool saturation metrics (total, idle, waiting) from postgres.js
 * without crashing if internal structures differ across versions.
 */
export function samplePoolStats(sqlClient: unknown, trackedConnectionCount: number): PoolStats {
  const internals = sqlClient as PostgresInternals | undefined;
  const max = typeof internals?.options?.max === "number" ? internals.options.max : 10;

  if (Array.isArray(internals?.connections)) {
    const conns = internals.connections;
    const total = Math.max(conns.length, trackedConnectionCount);
    const active = conns.filter((c) => Boolean(c?.query) || Boolean(c?.reserved)).length;
    const idle = Math.max(0, total - active);
    const waiting =
      typeof internals?.queries?.length === "number" ? Math.max(0, internals.queries.length) : 0;
    return { total, idle, waiting, max };
  }

  const total = Math.max(0, trackedConnectionCount);
  const idle = total;
  const waiting = 0;
  return { total, idle, waiting, max };
}

// Track new connections via the debug callback (fires on every query with the connection id).
// Track closures via onclose. This gives us a live total even when internals aren't exposed.
const client = postgres(config.DATABASE_URL, {
  debug(connId) {
    if (!seenConnections.has(connId)) {
      seenConnections.add(connId);
    }
    recordPoolSnapshot();
  },
  onclose(connId) {
    seenConnections.delete(connId);
    recordPoolSnapshot();
  },
});

export function getPoolStats(): PoolStats {
  return samplePoolStats(client, seenConnections.size);
}

export function recordPoolSnapshot(): PoolStats {
  const stats = getPoolStats();
  updateDbPoolMetrics(stats);
  return stats;
}

// Initialize metrics immediately with current snapshot.
recordPoolSnapshot();

export const db = drizzle(client, { schema });

// Exposed so graceful shutdown (issue #112 / #363) can close the connection pool.
export const pgClient = client;

let poolLogInterval: ReturnType<typeof setInterval> | undefined;

/** Start periodic pool stats sampling and logging. Warn when the pool is under pressure. */
export function startPoolMetrics(intervalMs = 30_000): void {
  if (poolLogInterval) return;
  recordPoolSnapshot();
  poolLogInterval = setInterval(() => {
    const stats = recordPoolSnapshot();
    rootLogger.info(
      {
        event: "db_pool_stats",
        total: stats.total,
        idle: stats.idle,
        waiting: stats.waiting,
        max: stats.max,
      },
      "DB pool stats",
    );
    if (stats.total >= stats.max - POOL_WARN_THRESHOLD || stats.waiting > 0) {
      rootLogger.warn(
        {
          event: "db_pool_pressure",
          total: stats.total,
          idle: stats.idle,
          waiting: stats.waiting,
          max: stats.max,
          threshold: POOL_WARN_THRESHOLD,
        },
        "DB pool near capacity",
      );
    }
  }, intervalMs);
  poolLogInterval.unref?.();
}

export function stopPoolMetrics(): void {
  if (poolLogInterval) {
    clearInterval(poolLogInterval);
    poolLogInterval = undefined;
  }
}
