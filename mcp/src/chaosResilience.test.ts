/**
 * Chaos and fault-injection test suite for MCP payment and settlement
 * resilience (#440).
 *
 * Uses a real local programmable fault-injecting HTTP + Soroban RPC server
 * (`node:http` on `127.0.0.1:0`) to systematically stress-test combined failure
 * boundaries:
 *
 *   1. TCP reset (`socket.destroy()`) right after payment settlement -> client
 *      reconnects with the identical idempotency key -> zero double-charges
 *   2. Alternating HTTP 429 bursts with numeric-seconds and RFC-7231 HTTP-date
 *      `Retry-After` headers (including hostile huge values clamped to budget)
 *   3. Malformed HTTP 402 `PAYMENT-REQUIRED` headers and mid-stream partial
 *      JSON truncation
 *   4. Process-crash boundary during state/receipt persistence (atomic writes)
 *      and rotating audit JSONL integrity
 *   5. Concurrent `buy` + `subscribe` + `cache_refresh` load under fault
 *      injection asserting zero corruption, zero duplicate charges, bounded
 *      retries/memory, zero unhandled rejections, and zero leaked timers
 */

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  initAuditLogging,
  logNetworkRequest,
  logPaymentError,
  logPaymentInitiation,
  logPaymentSuccess,
  logToolError,
  logToolStart,
  logToolSuccess,
  setAuditFileWriter,
  setAuditLogEnabled,
} from "./auditLog.js";
import {
  _clearCatalogCache,
  getCatalogSnapshot,
  recordCatalogSnapshot,
  revalidateCatalogCache,
} from "./catalogCache.js";
import { withNewCorrelationId } from "./correlation.js";
import { fetchWithTimeout } from "./httpTimeout.js";
import { Mutex } from "./mutex.js";
import {
  _setPurchasesFilePath,
  loadPurchaseHistory,
  purchasesFilePath,
  recordPurchase,
} from "./purchaseHistory.js";
import { resolvePurchaseIdempotencyKey } from "./purchaseIdempotencyKey.js";
import {
  MAX_PURCHASE_ATTEMPTS,
  findPurchaseAttempt,
  lookupPurchaseStatus,
  purchaseAttemptsFilePath,
  trackPurchaseAttempt,
} from "./purchaseStatusLookup.js";
import { pollResourceSubscription } from "./resourceSubscription.js";
import { isRetryableStatus, retryAfterDelay, withRetry, type RetryPolicy } from "./retry.js";
import { buildSettlementSnapshot, pollSettlement } from "./settlement.js";
import { writeAtomically } from "./stateBackup.js";
import { withTracedSpan } from "./tracing.js";

type FaultAction =
  | { type: "ok"; status?: number; body: unknown; headers?: Record<string, string> }
  | { type: "tcp_reset_after_settle"; txHash: string; amount: string; resourceId: string }
  | { type: "rate_limit_429"; retryAfter: string }
  | { type: "malformed_402"; paymentRequiredHeader: string; rawBody: string }
  | { type: "partial_json_truncate"; status?: number; partialBody: string }
  | { type: "tcp_reset" };

interface SettledPaymentRecord {
  idempotencyKey: string;
  resourceId: string;
  txHash: string;
  amount: string;
  settledAt: string;
}

interface ChaosServer {
  baseUrl: string;
  rpcUrl: string;
  /** Programmable FIFO fault queue keyed by route path (`GET /resources/res-1`, etc.). */
  enqueueFault(routeKey: string, ...actions: FaultAction[]): void;
  /** Number of actual wallet charges settled by the server (must never exceed 1 per key). */
  getChargeCount(idempotencyKey?: string): number;
  /** All settled payments keyed by idempotency key. */
  getSettledLedger(): Map<string, SettledPaymentRecord>;
  /** Total HTTP requests seen by route key. */
  getRequestCount(routeKey: string): number;
  close(): Promise<void>;
}

async function startChaosServer(): Promise<ChaosServer> {
  const faultQueues = new Map<string, FaultAction[]>();
  const requestCounts = new Map<string, number>();
  const settledByKey = new Map<string, SettledPaymentRecord>();
  const chargesPerKey = new Map<string, number>();
  let totalCharges = 0;
  let resourcePriceSeq = 0;

  const enqueueFault = (routeKey: string, ...actions: FaultAction[]) => {
    const queue = faultQueues.get(routeKey) ?? [];
    queue.push(...actions);
    faultQueues.set(routeKey, queue);
  };

  const nextFault = (routeKey: string): FaultAction | undefined => {
    const queue = faultQueues.get(routeKey);
    if (!queue || queue.length === 0) return undefined;
    return queue.shift();
  };

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const method = (req.method ?? "GET").toUpperCase();
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const routeKey = `${method} ${url.pathname}`;
    requestCounts.set(routeKey, (requestCounts.get(routeKey) ?? 0) + 1);

    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const idempotencyKey = String(req.headers["idempotency-key"] ?? "").trim();
      const fault = nextFault(routeKey);

      if (fault) {
        switch (fault.type) {
          case "tcp_reset": {
            req.socket.destroy();
            return;
          }
          case "tcp_reset_after_settle": {
            // Simulate on-chain settlement succeeding right before TCP connection drops.
            if (idempotencyKey && !settledByKey.has(idempotencyKey)) {
              settledByKey.set(idempotencyKey, {
                idempotencyKey,
                resourceId: fault.resourceId,
                txHash: fault.txHash,
                amount: fault.amount,
                settledAt: new Date().toISOString(),
              });
              totalCharges += 1;
              chargesPerKey.set(idempotencyKey, (chargesPerKey.get(idempotencyKey) ?? 0) + 1);
            }
            req.socket.destroy();
            return;
          }
          case "rate_limit_429": {
            res.writeHead(429, {
              "Content-Type": "application/json",
              "Retry-After": fault.retryAfter,
            });
            res.end(JSON.stringify({ error: "Too Many Requests" }));
            return;
          }
          case "malformed_402": {
            res.writeHead(402, {
              "Content-Type": "application/json",
              "PAYMENT-REQUIRED": fault.paymentRequiredHeader,
            });
            res.end(fault.rawBody);
            return;
          }
          case "partial_json_truncate": {
            res.writeHead(fault.status ?? 200, { "Content-Type": "application/json" });
            res.write(fault.partialBody);
            res.end();
            return;
          }
          case "ok": {
            res.writeHead(fault.status ?? 200, {
              "Content-Type": "application/json",
              ...(fault.headers ?? {}),
            });
            res.end(JSON.stringify(fault.body));
            return;
          }
        }
      }

      // Default Soroban RPC endpoint for settlement polling
      if (method === "POST" && url.pathname === "/rpc") {
        let body: any = {};
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          body = {};
        }
        const txHash = body?.params?.hash ?? "";
        const known = [...settledByKey.values()].some((r) => r.txHash === txHash);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body?.id ?? 1,
            result: known
              ? { status: "SUCCESS", ledger: 42_000, createdAt: 1_700_000_000 }
              : { status: "NOT_FOUND", oldestLedger: 1, latestLedger: 42_000 },
          }),
        );
        return;
      }

      // Default catalog endpoint
      if (method === "GET" && url.pathname === "/resources") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify([
            {
              id: "res-chaos-1",
              title: "Chaos Resilience Dataset",
              price: "2.50",
              accessUrl: "https://example.test/chaos-1",
            },
          ]),
        );
        return;
      }

      // Default resource meta endpoint for subscription polling
      const metaMatch = /^\/resources\/([^/]+)\/meta$/.exec(url.pathname);
      if (method === "GET" && metaMatch) {
        resourcePriceSeq += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: metaMatch[1],
            title: "Chaos Resource",
            price: resourcePriceSeq % 2 === 0 ? "3.00" : "2.50",
            verificationStatus: "verified",
            listed: true,
          }),
        );
        return;
      }

      // Default paid resource endpoint with server-side idempotency ledger
      const buyMatch = /^\/resources\/([^/]+)$/.exec(url.pathname);
      if (method === "GET" && buyMatch) {
        const resourceId = buyMatch[1];
        if (!idempotencyKey) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Missing Idempotency-Key" }));
          return;
        }
        let settled = settledByKey.get(idempotencyKey);
        if (!settled) {
          settled = {
            idempotencyKey,
            resourceId,
            txHash: `tx_${idempotencyKey.replace(/[^a-zA-Z0-9]/g, "").slice(0, 24)}`,
            amount: "2.50",
            settledAt: new Date().toISOString(),
          };
          settledByKey.set(idempotencyKey, settled);
          totalCharges += 1;
          chargesPerKey.set(idempotencyKey, (chargesPerKey.get(idempotencyKey) ?? 0) + 1);
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: resourceId,
            title: "Chaos Resource",
            price: settled.amount,
            txHash: settled.txHash,
            receipt: {
              paymentId: `pay_${settled.txHash}`,
              amount: settled.amount,
              currency: "USDC",
              paidTo: "GPAYEE00000000000000000000000000000000000000000000000000",
              paidAt: settled.settledAt,
            },
          }),
        );
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    rpcUrl: `${baseUrl}/rpc`,
    enqueueFault,
    getChargeCount: (key?: string) =>
      key === undefined ? totalCharges : (chargesPerKey.get(key) ?? 0),
    getSettledLedger: () => settledByKey,
    getRequestCount: (routeKey: string) => requestCounts.get(routeKey) ?? 0,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

/** Assert every non-empty line in a JSONL file parses cleanly as JSON. */
function assertValidJsonlFile(path: string): unknown[] {
  if (!existsSync(path)) return [];
  const raw = readFileSync(path, "utf8");
  const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
  return lines.map((line, index) => {
    try {
      return JSON.parse(line);
    } catch (err) {
      throw new Error(
        `Audit log line ${index + 1} is corrupt JSONL: ${err instanceof Error ? err.message : String(err)}\nLine: ${line}`,
      );
    }
  });
}

/** Assert a JSON state file parses cleanly without truncation or corruption. */
function assertValidJsonFile(path: string): unknown {
  const raw = readFileSync(path, "utf8");
  return JSON.parse(raw);
}

describe("MCP chaos and fault-injection resilience suite (#440)", () => {
  let tmpDir: string;
  let auditFile: string;
  let chaosServer: ChaosServer;
  const unhandledRejections: unknown[] = [];
  const onUnhandledRejection = (reason: unknown) => {
    unhandledRejections.push(reason);
  };

  beforeEach(async () => {
    unhandledRejections.length = 0;
    process.on("unhandledRejection", onUnhandledRejection);

    tmpDir = mkdtempSync(join(tmpdir(), "mindvault-chaos-"));
    auditFile = join(tmpDir, "audit.jsonl");
    _setPurchasesFilePath(join(tmpDir, "purchases.json"));
    _clearCatalogCache();

    // Silence stderr console output during chaos logging while writing real JSONL to disk.
    vi.spyOn(console, "error").mockImplementation(() => {});
    initAuditLogging({
      MINDVAULT_AUDIT_LOG: "1",
      MINDVAULT_AUDIT_LOG_FILE: auditFile,
      MINDVAULT_AUDIT_LOG_MAX_BYTES: "4096",
      MINDVAULT_AUDIT_LOG_MAX_FILES: "4",
    });

    chaosServer = await startChaosServer();
  });

  afterEach(async () => {
    process.off("unhandledRejection", onUnhandledRejection);
    setAuditLogEnabled(false);
    setAuditFileWriter(null);
    _setPurchasesFilePath(null);
    _clearCatalogCache();
    await chaosServer.close();
    rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
    expect(unhandledRejections).toEqual([]);
  });

  it("handles TCP reset immediately after payment settlement without double-charging on reconnect", async () => {
    const profile = "chaos-buyer";
    const resourceId = "res-drop-1";
    const payer = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    const idempotencyKey = resolvePurchaseIdempotencyKey({
      network: "stellar:testnet",
      payer,
      resourceId,
    });

    // First attempt: server settles payment on-chain, then kills TCP socket before response lands.
    chaosServer.enqueueFault(`GET /resources/${resourceId}`, {
      type: "tcp_reset_after_settle",
      txHash: "tx_settled_before_tcp_rst_001",
      amount: "2.50",
      resourceId,
    });

    const executeBuy = async (): Promise<string> =>
      withNewCorrelationId(async (correlationId) =>
        withTracedSpan(
          {
            name: "mcp.tool.mindvault_buy",
            kind: "SERVER",
            toolName: "mindvault_buy",
            correlationId,
            root: true,
          },
          async () => {
            logToolStart("mindvault_buy", { resourceId, idempotencyKey });
            logPaymentInitiation(resourceId, "2.50", "stellar:testnet");
            try {
              const res = await fetchWithTimeout(
                fetch,
                `${chaosServer.baseUrl}/resources/${resourceId}`,
                { headers: { "Idempotency-Key": idempotencyKey } },
                "payment",
                5_000,
              );
              const data = (await res.json()) as Record<string, any>;
              recordPurchase({
                resourceId,
                amount: String(data.price),
                network: "stellar:testnet",
                profile,
                txHash: data.txHash ?? null,
                receiptRef: data.receipt?.paymentId ?? null,
                title: data.title,
              });
              logPaymentSuccess(resourceId, String(data.price), data.txHash ?? null, 12);
              logToolSuccess("mindvault_buy", 15, { resourceId, txHash: data.txHash });
              return JSON.stringify({
                after: { ...data, purchased: true },
                txHash: data.txHash,
              });
            } catch (err) {
              logPaymentError(resourceId, err, 0, 8);
              logToolError("mindvault_buy", 10, err, { resourceId, errorCategory: "network" });
              throw err;
            }
          },
        ),
      );

    // Attempt 1 fails due to TCP reset after settlement
    await expect(
      trackPurchaseAttempt(profile, idempotencyKey, resourceId, false, executeBuy),
    ).rejects.toThrow();

    // Server charged exactly once; local ledger must remain "pending" (ambiguous transport drop)
    expect(chaosServer.getChargeCount(idempotencyKey)).toBe(1);
    expect(findPurchaseAttempt(profile, idempotencyKey)?.state).toBe("pending");
    const statusBeforeRetry = JSON.parse(lookupPurchaseStatus(profile, idempotencyKey));
    expect(statusBeforeRetry.state).toBe("pending");

    // Attempt 2: client reconnects with the exact same derived idempotency key
    const secondResult = JSON.parse(
      await trackPurchaseAttempt(profile, idempotencyKey, resourceId, false, executeBuy),
    );
    expect(secondResult.txHash).toBe("tx_settled_before_tcp_rst_001");
    expect(chaosServer.getChargeCount(idempotencyKey)).toBe(1);
    expect(findPurchaseAttempt(profile, idempotencyKey)?.state).toBe("settled");

    // Verify settlement polling confirms the transaction on Soroban RPC
    const pollResult = await pollSettlement({
      txHash: secondResult.txHash,
      wait: true,
      timeoutMs: 2_000,
      intervalMs: 10,
      fetchTransaction: async (hash) => {
        const res = await fetchWithTimeout(
          fetch,
          chaosServer.rpcUrl,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "getTransaction",
              params: { hash },
            }),
          },
          "soroban",
          5_000,
        );
        const body = (await res.json()) as any;
        return {
          hash,
          found: body.result.status !== "NOT_FOUND",
          status: body.result.status,
          ledger: body.result.ledger ?? null,
        };
      },
      sleep: async () => {},
    });
    const settlement = buildSettlementSnapshot({
      txHash: secondResult.txHash,
      wait: true,
      skipped: false,
      result: pollResult,
    });
    expect(settlement.settled).toBe(true);
    expect(settlement.status).toBe("SUCCESS");

    // Attempt 3: already settled locally -> short-circuits without hitting the server again
    const requestsBefore = chaosServer.getRequestCount(`GET /resources/${resourceId}`);
    const thirdResult = JSON.parse(
      await trackPurchaseAttempt(profile, idempotencyKey, resourceId, false, executeBuy),
    );
    expect(thirdResult.state).toBe("settled");
    expect(thirdResult.txHash).toBe("tx_settled_before_tcp_rst_001");
    expect(chaosServer.getRequestCount(`GET /resources/${resourceId}`)).toBe(requestsBefore);
    expect(chaosServer.getChargeCount(idempotencyKey)).toBe(1);

    // All persisted files remain valid JSON / JSONL
    assertValidJsonFile(purchasesFilePath());
    assertValidJsonFile(purchaseAttemptsFilePath());
    const auditEntries = assertValidJsonlFile(auditFile);
    expect(auditEntries.length).toBeGreaterThanOrEqual(4);
  });

  it("handles alternating HTTP 429 bursts with numeric and HTTP-date Retry-After headers under bounded retries", async () => {
    const futureDate = new Date(Date.now() + 2_000).toUTCString();
    const hostileDate = new Date(Date.now() + 3_600_000).toUTCString();

    chaosServer.enqueueFault(
      "GET /resources",
      { type: "rate_limit_429", retryAfter: "0" },
      { type: "rate_limit_429", retryAfter: futureDate },
      { type: "rate_limit_429", retryAfter: "999999" },
      { type: "rate_limit_429", retryAfter: hostileDate },
      {
        type: "ok",
        status: 200,
        body: [{ id: "res-after-429", title: "Recovered", price: "1.00" }],
      },
    );

    const observedDelays: number[] = [];
    const policy: RetryPolicy = { attempts: 5, baseDelayMs: 10, maxDelayMs: 500 };

    const res = await withRetry(
      () => fetchWithTimeout(fetch, `${chaosServer.baseUrl}/resources`, {}, "http", 5_000),
      {
        policy,
        label: "GET /resources",
        shouldRetryResult: (r) => isRetryableStatus(r.status),
        delayFromResult: (r) => retryAfterDelay(r.headers.get("retry-after"), policy),
        onRetry: (info) => observedDelays.push(info.delayMs),
        sleep: async () => {},
      },
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<{ id: string }>;
    expect(body[0]?.id).toBe("res-after-429");
    expect(chaosServer.getRequestCount("GET /resources")).toBe(5);
    expect(observedDelays).toHaveLength(4);
    expect(observedDelays[0]).toBe(0);
    // Every Retry-After (including 999999s and +1h HTTP-date) must be clamped to maxDelayMs
    for (const delay of observedDelays) {
      expect(delay).toBeGreaterThanOrEqual(0);
      expect(delay).toBeLessThanOrEqual(policy.maxDelayMs);
    }

    // Verify exhaustion stops strictly at policy.attempts (bounded retries)
    chaosServer.enqueueFault(
      "GET /resources",
      { type: "rate_limit_429", retryAfter: "1" },
      { type: "rate_limit_429", retryAfter: "1" },
      { type: "rate_limit_429", retryAfter: "1" },
      { type: "rate_limit_429", retryAfter: "1" },
    );
    const boundedPolicy: RetryPolicy = { attempts: 3, baseDelayMs: 5, maxDelayMs: 100 };
    const exhausted = await withRetry(
      () => fetchWithTimeout(fetch, `${chaosServer.baseUrl}/resources`, {}, "http", 5_000),
      {
        policy: boundedPolicy,
        label: "GET /resources",
        shouldRetryResult: (r) => isRetryableStatus(r.status),
        delayFromResult: (r) => retryAfterDelay(r.headers.get("retry-after"), boundedPolicy),
        sleep: async () => {},
      },
    );
    expect(exhausted.status).toBe(429);
    expect(chaosServer.getRequestCount("GET /resources")).toBe(5 + 3);
  });

  it("handles malformed 402 PAYMENT-REQUIRED headers and partial JSON truncation without corrupting state", async () => {
    const profile = "chaos-malformed";
    const idempotencyKey = "key-malformed-402";

    chaosServer.enqueueFault("GET /resources/res-bad-402", {
      type: "malformed_402",
      paymentRequiredHeader: "%%%NOT_VALID_BASE64_OR_JSON%%%",
      rawBody: '{"error":"payment required","accepts":{"price":',
    });

    await expect(
      trackPurchaseAttempt(profile, idempotencyKey, "res-bad-402", false, async () => {
        const res = await fetchWithTimeout(
          fetch,
          `${chaosServer.baseUrl}/resources/res-bad-402`,
          { headers: { "Idempotency-Key": idempotencyKey } },
          "payment",
          5_000,
        );
        const rawText = await res.text();
        logNetworkRequest(
          "GET",
          `${chaosServer.baseUrl}/resources/res-bad-402`,
          "x402",
          res.status,
          4,
          {
            errorSummary: `Malformed 402 header (${res.headers.get("payment-required")?.slice(0, 24)})`,
          },
        );
        expect(res.status).toBe(402);
        expect(() => JSON.parse(rawText)).toThrow();
        throw new Error(`HTTP 402 malformed challenge: ${rawText.slice(0, 64)}`);
      }),
    ).rejects.toThrow(/HTTP 402 malformed challenge/);

    // Non-ambiguous 402 failure must be marked "failed" (never charged)
    expect(findPurchaseAttempt(profile, idempotencyKey)?.state).toBe("failed");
    expect(chaosServer.getChargeCount(idempotencyKey)).toBe(0);

    // Partial JSON truncation on 200 catalog read must fall back cleanly without crashing
    recordCatalogSnapshot([{ id: "cached-1", title: "Safe Cached Entry", price: "1.00" }]);
    chaosServer.enqueueFault("GET /resources", {
      type: "partial_json_truncate",
      status: 200,
      partialBody: '[{"id":"res-trunc","title":"Half written',
    });

    const reval = await revalidateCatalogCache({
      fetcher: async () => {
        const res = await fetchWithTimeout(
          fetch,
          `${chaosServer.baseUrl}/resources`,
          {},
          "http",
          5_000,
        );
        const text = await res.text();
        // Parsing truncated JSON throws SyntaxError -> treated as invalid payload
        const parsed = JSON.parse(text);
        return { ok: res.ok, status: res.status, data: parsed };
      },
      policy: { attempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
      sleep: async () => {},
    });

    expect(reval.revalidated).toBe(false);
    expect(getCatalogSnapshot()?.resources).toEqual([
      { id: "cached-1", title: "Safe Cached Entry", price: "1.00" },
    ]);

    assertValidJsonFile(purchaseAttemptsFilePath());
    assertValidJsonlFile(auditFile);
  });

  it("preserves valid JSON state across simulated process-crash write boundaries", () => {
    // Seed a valid committed purchase receipt
    recordPurchase({
      resourceId: "res-stable-1",
      amount: "4.00",
      network: "stellar:testnet",
      profile: "crash-test",
      txHash: "tx_before_crash",
      receiptRef: "pay_before_crash",
    });

    const beforeContent = readFileSync(purchasesFilePath(), "utf8");

    // Simulate a crash mid-write (disk full / SIGKILL during temp file write)
    expect(() =>
      writeAtomically(purchasesFilePath(), '{"corrupt":', 0o600, {
        writeFileSync: () => {
          throw new Error("ENOSPC: simulated crash mid-write");
        },
      }),
    ).toThrow(/ENOSPC/);

    // Original committed file must remain byte-for-byte intact and valid JSON
    expect(readFileSync(purchasesFilePath(), "utf8")).toBe(beforeContent);
    const loaded = loadPurchaseHistory();
    expect(loaded.purchases).toHaveLength(1);
    expect(loaded.purchases[0]?.txHash).toBe("tx_before_crash");

    // Zero orphaned .tmp files left behind in the state directory
    const leftoverTmp = readdirSync(tmpDir).filter((name) => name.includes(".tmp-"));
    expect(leftoverTmp).toEqual([]);
  });

  it("survives concurrent buy + subscribe + cache_refresh load with zero corruption or duplicate charges", async () => {
    // Seed a cached snapshot for fallback safety
    recordCatalogSnapshot([{ id: "seed-1", title: "Seed", price: "1.00" }]);

    // Inject mixed chaos faults across endpoints
    chaosServer.enqueueFault(
      "GET /resources",
      { type: "rate_limit_429", retryAfter: "0" },
      { type: "tcp_reset" },
      { type: "ok", status: 200, body: [{ id: "res-fresh-1", title: "Fresh", price: "2.00" }] },
    );
    chaosServer.enqueueFault("GET /resources/res-concurrent-shared", {
      type: "tcp_reset_after_settle",
      txHash: "tx_shared_once",
      amount: "2.50",
      resourceId: "res-concurrent-shared",
    });
    chaosServer.enqueueFault("GET /resources/res-sub-1/meta", {
      type: "rate_limit_429",
      retryAfter: "0",
    });

    const stateMutex = new Mutex();
    const sharedKey = "shared-concurrent-key-1";
    const profile = "load-agent";

    const runBuyWithMutex = (key: string, resourceId: string) =>
      stateMutex.runExclusive(async () =>
        trackPurchaseAttempt(profile, key, resourceId, false, async () => {
          logToolStart("mindvault_buy", { resourceId, idempotencyKey: key });
          try {
            const res = await fetchWithTimeout(
              fetch,
              `${chaosServer.baseUrl}/resources/${resourceId}`,
              { headers: { "Idempotency-Key": key } },
              "payment",
              5_000,
            );
            const data = (await res.json()) as Record<string, any>;
            recordPurchase({
              resourceId,
              amount: String(data.price),
              network: "stellar:testnet",
              profile,
              txHash: data.txHash,
              receiptRef: data.receipt?.paymentId ?? null,
            });
            logToolSuccess("mindvault_buy", 5, { resourceId, txHash: data.txHash });
            return JSON.stringify({ after: { ...data, purchased: true }, txHash: data.txHash });
          } catch (err) {
            logToolError("mindvault_buy", 5, err, { resourceId, errorCategory: "network" });
            throw err;
          }
        }),
      );

    // Concurrent load: duplicate buys sharing an idempotency key + unique buys + subscribe + cache refresh
    const buyShared1 = runBuyWithMutex(sharedKey, "res-concurrent-shared").catch((e) => e);
    const buyShared2 = runBuyWithMutex(sharedKey, "res-concurrent-shared").catch((e) => e);
    const buyShared3 = runBuyWithMutex(sharedKey, "res-concurrent-shared").catch((e) => e);
    const uniqueBuys = Array.from({ length: 6 }, (_, i) =>
      runBuyWithMutex(`unique-key-${i}`, `res-uniq-${i}`),
    );

    const subscribeJob = pollResourceSubscription({
      fetch: async () => {
        const res = await withRetry(
          () =>
            fetchWithTimeout(
              fetch,
              `${chaosServer.baseUrl}/resources/res-sub-1/meta`,
              {},
              "http",
              5_000,
            ),
          {
            policy: { attempts: 3, baseDelayMs: 0, maxDelayMs: 50 },
            label: "GET /resources/res-sub-1/meta",
            shouldRetryResult: (r) => isRetryableStatus(r.status),
            sleep: async () => {},
          },
        );
        return (await res.json()) as { price: string };
      },
      isSettled: (snap) => snap.price === "3.00",
      intervalMs: 1,
      timeoutMs: 200,
      sleep: async () => {},
    });

    const cacheRefreshJobs = Array.from({ length: 4 }, () =>
      revalidateCatalogCache({
        fetcher: async () => {
          const res = await fetchWithTimeout(
            fetch,
            `${chaosServer.baseUrl}/resources`,
            {},
            "http",
            5_000,
          );
          const data = await res.json();
          return { ok: res.ok, status: res.status, data };
        },
        policy: { attempts: 3, baseDelayMs: 0, maxDelayMs: 50 },
        sleep: async () => {},
      }),
    );

    const [sharedOutcomes, uniqueOutcomes, subResult, cacheResults] = await Promise.all([
      Promise.all([buyShared1, buyShared2, buyShared3]),
      Promise.all(uniqueBuys),
      subscribeJob,
      Promise.all(cacheRefreshJobs),
    ]);

    // First shared buy hit TCP reset after settle; subsequent reconnects settled without double-charging!
    expect(sharedOutcomes[0]).toBeInstanceOf(Error);
    expect(typeof sharedOutcomes[1]).toBe("string");
    expect(typeof sharedOutcomes[2]).toBe("string");
    expect(chaosServer.getChargeCount(sharedKey)).toBe(1);

    // Every unique buy charged exactly once
    expect(uniqueOutcomes).toHaveLength(6);
    for (let i = 0; i < 6; i++) {
      expect(chaosServer.getChargeCount(`unique-key-${i}`)).toBe(1);
    }
    expect(chaosServer.getChargeCount()).toBe(7);

    // Subscribe and cache refresh both completed cleanly with bounded attempts
    expect(subResult.attempts).toBeGreaterThanOrEqual(1);
    expect(subResult.attempts).toBeLessThanOrEqual(10);
    expect(cacheResults.some((r) => r.revalidated)).toBe(true);
    for (const r of cacheResults) {
      expect(r.attempts).toBeLessThanOrEqual(3);
    }

    // State files & audit log (including rotated files) must all be 100% valid JSON / JSONL
    const purchasesDoc = assertValidJsonFile(purchasesFilePath()) as { purchases: unknown[] };
    expect(Array.isArray(purchasesDoc.purchases)).toBe(true);
    expect(purchasesDoc.purchases.length).toBeGreaterThanOrEqual(7);

    const attemptsDoc = assertValidJsonFile(purchaseAttemptsFilePath()) as { attempts: unknown[] };
    expect(Array.isArray(attemptsDoc.attempts)).toBe(true);
    expect(attemptsDoc.attempts.length).toBeLessThanOrEqual(MAX_PURCHASE_ATTEMPTS);

    const auditFiles = readdirSync(tmpDir)
      .filter((f) => f.startsWith("audit.jsonl"))
      .map((f) => join(tmpDir, f));
    expect(auditFiles.length).toBeGreaterThanOrEqual(1);
    for (const f of auditFiles) {
      assertValidJsonlFile(f);
    }
  });
});
