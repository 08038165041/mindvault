import http, { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import request from "supertest";
import { describe, it, expect, beforeEach } from "vitest";
import {
  isAccepting,
  beginShutdown,
  incInFlight,
  decInFlight,
  inFlightCount,
  whenDrained,
  executeGracefulShutdown,
  __resetLifecycle,
} from "./lifecycle.js";
import { evaluateReadiness } from "./readiness.js";
import { inFlightMiddleware } from "../middleware/inFlight.js";

function httpGet(
  port: number,
  path: string,
  agent?: http.Agent,
): Promise<{ statusCode: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method: "GET", agent }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        data += chunk;
      });
      res.on("end", () => {
        resolve({ statusCode: res.statusCode ?? 0, body: data, headers: res.headers });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

describe("lifecycle", () => {
  beforeEach(() => {
    __resetLifecycle();
  });

  it("accepts connections until shutdown begins", () => {
    expect(isAccepting()).toBe(true);
    beginShutdown();
    expect(isAccepting()).toBe(false);
  });

  it("tracks the in-flight request count without going negative", () => {
    incInFlight();
    incInFlight();
    expect(inFlightCount()).toBe(2);
    decInFlight();
    expect(inFlightCount()).toBe(1);
    decInFlight();
    decInFlight();
    expect(inFlightCount()).toBe(0);
  });

  it("whenDrained resolves immediately when idle", async () => {
    await expect(whenDrained()).resolves.toBeUndefined();
  });

  it("whenDrained resolves once the last in-flight request finishes", async () => {
    incInFlight();
    incInFlight();

    let resolved = false;
    const drained = whenDrained().then(() => {
      resolved = true;
    });

    decInFlight();
    expect(resolved).toBe(false); // still one in flight

    decInFlight();
    await drained;
    expect(resolved).toBe(true);
  });

  it("flips /ready to 503 immediately on shutdown while draining slow request, idle keep-alive socket, and active worker before closing DB pool (#363)", async () => {
    const events: string[] = [];
    let releaseSlowRequest!: () => void;
    let slowRequestStarted!: () => void;
    const slowRequestEntered = new Promise<void>((resolve) => {
      slowRequestStarted = resolve;
    });

    const app = express();
    app.use(inFlightMiddleware);
    app.get("/ready", async (_req, res) => {
      const { httpStatus, body } = await evaluateReadiness(async () => ({
        database: { status: "ok", latencyMs: 1 },
        sorobanRpc: { status: "ok", latencyMs: 1 },
      }));
      res.status(httpStatus).json(body);
    });
    app.get("/ping", (_req, res) => {
      res.status(200).json({ ok: true });
    });
    app.get("/slow-payment", async (_req, res) => {
      events.push("slow_request_started");
      slowRequestStarted();
      await new Promise<void>((resolve) => {
        releaseSlowRequest = resolve;
      });
      events.push("slow_request_responding");
      res.status(200).json({ settled: true });
    });

    const server: Server = await new Promise((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    server.keepAliveTimeout = 60_000;
    const { port } = server.address() as AddressInfo;

    // 1. Establish an idle HTTP/1.1 keep-alive connection (normally blocks server.close() for 60s).
    const idleAgent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    let idleSocketClosed = false;
    const pingRes = await httpGet(port, "/ping", idleAgent);
    expect(pingRes.statusCode).toBe(200);

    const idleSockets = Object.values(idleAgent.freeSockets).flat();
    expect(idleSockets.length).toBeGreaterThan(0);
    for (const sock of idleSockets) {
      sock?.on("close", () => {
        idleSocketClosed = true;
        events.push("idle_socket_closed");
      });
    }

    // 2. Start an in-flight slow payment request on a separate keep-alive agent.
    const slowAgent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const slowRequestPromise = httpGet(port, "/slow-payment", slowAgent);
    await slowRequestEntered;

    // 3. Simulate a running background worker with an active tick + interval timer.
    let releaseWorkerTick!: () => void;
    let workerStopped = false;
    const activeWorkerTick = new Promise<void>((resolve) => {
      releaseWorkerTick = () => {
        events.push("worker_tick_finished");
        resolve();
      };
    });
    const workerInterval = setInterval(() => {}, 60_000);
    const worker = {
      name: "testWorker",
      stop: async () => {
        workerStopped = true;
        clearInterval(workerInterval);
        events.push("worker_timer_stopped");
        await activeWorkerTick;
      },
    };

    // 4. Trigger graceful shutdown.
    const shutdownStartMs = Date.now();
    const shutdownPromise = executeGracefulShutdown({
      signal: "SIGTERM",
      server,
      timeoutMs: 5_000,
      workers: [worker],
      closeResources: async () => {
        events.push("db_pool_closed");
      },
    });

    // Immediately upon shutdown, /ready returns 503 without waiting for drain.
    const readyDuringShutdown = await request(app).get("/ready");
    expect(readyDuringShutdown.status).toBe(503);
    expect(readyDuringShutdown.body.status).toBe("shutting_down");

    // Worker timer was stopped immediately.
    expect(workerStopped).toBe(true);

    // Release the slow payment request and the active worker tick.
    releaseSlowRequest();
    releaseWorkerTick();

    const [slowRes, shutdownResult] = await Promise.all([slowRequestPromise, shutdownPromise]);
    const elapsedMs = Date.now() - shutdownStartMs;

    idleAgent.destroy();
    slowAgent.destroy();

    expect(slowRes.statusCode).toBe(200);
    expect(JSON.parse(slowRes.body)).toEqual({ settled: true });
    expect(shutdownResult.forced).toBe(false);
    expect(shutdownResult.timedOut).toBe(false);
    expect(shutdownResult.remainingInFlight).toBe(0);
    expect(idleSocketClosed).toBe(true);
    // Completed promptly instead of waiting for 60s keepAliveTimeout.
    expect(elapsedMs).toBeLessThan(2_000);

    // Verify strict teardown ordering: DB pool closed ONLY after slow request and worker drained.
    const dbCloseIndex = events.indexOf("db_pool_closed");
    expect(dbCloseIndex).toBeGreaterThan(events.indexOf("slow_request_responding"));
    expect(dbCloseIndex).toBeGreaterThan(events.indexOf("worker_tick_finished"));
    expect(dbCloseIndex).toBeGreaterThan(events.indexOf("worker_timer_stopped"));
  });

  it("force-closes straggler connections after timeoutMs and still closes DB pool (#363)", async () => {
    let requestEntered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      requestEntered = resolve;
    });

    const app = express();
    app.use(inFlightMiddleware);
    app.get("/hung", (_req, _res) => {
      requestEntered();
      // Intentionally never responds to simulate a hung upstream.
    });

    const server: Server = await new Promise((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const { port } = server.address() as AddressInfo;

    const hungClientPromise = httpGet(port, "/hung").catch(() => null);
    await enteredPromise;

    let poolClosed = false;
    const startMs = Date.now();
    const result = await executeGracefulShutdown({
      signal: "SIGINT",
      server,
      timeoutMs: 120,
      closeResources: async () => {
        poolClosed = true;
      },
    });
    const elapsedMs = Date.now() - startMs;

    await hungClientPromise;

    expect(result.forced).toBe(true);
    expect(result.timedOut).toBe(true);
    expect(poolClosed).toBe(true);
    expect(elapsedMs).toBeLessThan(1_500);
  });
});
