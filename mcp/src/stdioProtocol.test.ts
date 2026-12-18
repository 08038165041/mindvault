/**
 * Stdio stdout guard and end-to-end JSON-RPC 2.0 protocol framing tests (#436).
 *
 * Verifies two layers of protection:
 *   1. Unit level: `installStdioGuard()` diverts `console.log/info/warn/debug`
 *      and stray non-JSON-RPC `process.stdout.write` calls to `process.stderr`
 *      while passing valid JSON-RPC 2.0 frames through verbatim.
 *   2. Process level: spawns `node dist/index.js` (or `tsx src/index.ts` when
 *      dist has not been built locally), drives a full MCP stdio smoke session,
 *      and verifies EVERY SINGLE LINE emitted on `stdout` is valid JSON-RPC 2.0.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installSmokeEnv } from "./installSmoke.js";
import {
  installStdioGuard,
  isStdioGuardInstalled,
  isValidJsonRpcLine,
  isValidJsonRpcMessage,
  isValidJsonRpcPayload,
  restoreStdioGuard,
} from "./stdioGuard.js";

const require = createRequire(import.meta.url);
const mcpRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

afterEach(() => {
  restoreStdioGuard();
  vi.restoreAllMocks();
});

describe("stdioGuard unit behavior (#436)", () => {
  it("validates JSON-RPC 2.0 frames and rejects stray text", () => {
    expect(isValidJsonRpcLine(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }))).toBe(true);
    expect(
      isValidJsonRpcLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: "req-2",
          error: { code: -32601, message: "Method not found" },
        }),
      ),
    ).toBe(true);
    expect(
      isValidJsonRpcLine(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })),
    ).toBe(true);
    expect(
      isValidJsonRpcLine(JSON.stringify([{ jsonrpc: "2.0", id: 1, result: { ok: true } }])),
    ).toBe(true);

    expect(isValidJsonRpcLine("Hello from third-party SDK")).toBe(false);
    expect(isValidJsonRpcLine('{"hello":"world"}')).toBe(false);
    expect(isValidJsonRpcLine('{"jsonrpc":"1.0","id":1,"result":{}}')).toBe(false);
    expect(isValidJsonRpcLine("{truncated")).toBe(false);
    expect(isValidJsonRpcMessage(null)).toBe(false);
    expect(isValidJsonRpcPayload("debug banner\n")).toBe(false);
  });

  it("redirects console.log, console.info, console.warn, and console.debug to stderr", () => {
    const stderrChunks: string[] = [];
    const stdoutChunks: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: any) => {
      stderrChunks.push(String(chunk));
      return true;
    });
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: any) => {
      stdoutChunks.push(String(chunk));
      return true;
    });

    const prevLevel = process.env.MCP_LOG_LEVEL;
    process.env.MCP_LOG_LEVEL = "debug";
    try {
      installStdioGuard();
      expect(isStdioGuardInstalled()).toBe(true);

      // eslint-disable-next-line no-console
      console.log("sdk startup message");
      // eslint-disable-next-line no-console
      console.info("sdk info message");
      // eslint-disable-next-line no-console
      console.warn("sdk warning message");
      // eslint-disable-next-line no-console
      console.debug("sdk debug message");

      expect(stdoutChunks).toHaveLength(0);
      const combinedStderr = stderrChunks.join("");
      expect(combinedStderr).toContain("[INFO] sdk startup message");
      expect(combinedStderr).toContain("[INFO] sdk info message");
      expect(combinedStderr).toContain("[WARN] sdk warning message");
      expect(combinedStderr).toContain("[DEBUG] sdk debug message");
    } finally {
      if (prevLevel === undefined) delete process.env.MCP_LOG_LEVEL;
      else process.env.MCP_LOG_LEVEL = prevLevel;
    }
  });

  it("blocks stray direct process.stdout.write while passing valid JSON-RPC 2.0 frames through", () => {
    const rawStdout: string[] = [];
    const rawStderr: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: any) => {
      rawStdout.push(String(chunk));
      return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: any) => {
      rawStderr.push(String(chunk));
      return true;
    });

    installStdioGuard();

    process.stdout.write("STRAY DEPENDENCY BANNER\n");
    const validFrame = `${JSON.stringify({ jsonrpc: "2.0", id: 7, result: { ok: true } })}\n`;
    process.stdout.write(validFrame);

    expect(rawStdout).toEqual([validFrame]);
    expect(rawStderr.join("")).toContain("STRAY DEPENDENCY BANNER");
  });

  it("is idempotent and cleanly restores original handlers", () => {
    installStdioGuard();
    installStdioGuard();
    expect(isStdioGuardInstalled()).toBe(true);
    restoreStdioGuard();
    expect(isStdioGuardInstalled()).toBe(false);
  });
});

function resolveServerSpawnArgs(): string[] {
  const builtEntry = join(mcpRoot, "dist", "index.js");
  if (existsSync(builtEntry)) {
    return [builtEntry];
  }
  const tsxCli = join(dirname(require.resolve("tsx/package.json")), "dist", "cli.mjs");
  return [tsxCli, join(mcpRoot, "src", "index.ts")];
}

describe("MCP stdio process stdout JSON-RPC 2.0 framing (#436)", () => {
  it("emits exclusively valid JSON-RPC 2.0 lines on stdout during full stdio smoke execution", async () => {
    const home = mkdtempSync(join(tmpdir(), "mindvault-stdio-framing-"));
    const spawnArgs = resolveServerSpawnArgs();

    try {
      const env = {
        ...installSmokeEnv(home),
        MINDVAULT_AUDIT_LOG: "1",
        MINDVAULT_METRICS: "1",
      };
      delete env.VITEST;

      const child = spawn(process.execPath, spawnArgs, {
        cwd: mcpRoot,
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });

      let stdoutBuffer = "";
      let stderrBuffer = "";
      const receivedLines: string[] = [];
      const responsesById = new Map<number, Record<string, unknown>>();

      let resolveWaiter: (() => void) | null = null;
      const waitForResponse = (id: number, timeoutMs = 15_000): Promise<Record<string, unknown>> =>
        new Promise((resolve, reject) => {
          const existing = responsesById.get(id);
          if (existing) {
            resolve(existing);
            return;
          }
          const timer = setTimeout(() => {
            reject(
              new Error(
                `Timed out waiting for JSON-RPC response id=${id}.\nstdout:\n${stdoutBuffer}\nstderr:\n${stderrBuffer}`,
              ),
            );
          }, timeoutMs);
          timer.unref?.();

          const check = () => {
            const found = responsesById.get(id);
            if (found) {
              clearTimeout(timer);
              resolveWaiter = null;
              resolve(found);
            }
          };
          resolveWaiter = check;
        });

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdoutBuffer += chunk;
        let newlineIdx = stdoutBuffer.indexOf("\n");
        while (newlineIdx !== -1) {
          const line = stdoutBuffer.slice(0, newlineIdx);
          stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1);
          if (line.trim().length > 0) {
            receivedLines.push(line);
            try {
              const parsed = JSON.parse(line) as Record<string, unknown>;
              if (typeof parsed.id === "number") {
                responsesById.set(parsed.id, parsed);
                resolveWaiter?.();
              }
            } catch {
              // Captured in receivedLines and asserted below.
            }
          }
          newlineIdx = stdoutBuffer.indexOf("\n");
        }
      });

      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderrBuffer += chunk;
      });

      const send = (msg: Record<string, unknown>) => {
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
      };

      // 1. Initialize handshake
      send({
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "stdio-framing-test", version: "1.0.0" },
        },
      });
      const initRes = await waitForResponse(1);
      expect(initRes.result).toBeDefined();

      // 2. Initialized notification
      send({ method: "notifications/initialized" });

      // 3. List tools
      send({ id: 2, method: "tools/list", params: {} });
      const listRes = await waitForResponse(2);
      expect(Array.isArray((listRes.result as any)?.tools)).toBe(true);

      // 4. Call verify_install
      send({
        id: 3,
        method: "tools/call",
        params: { name: "mindvault_verify_install", arguments: {} },
      });
      const verifyRes = await waitForResponse(3);
      expect(verifyRes.result).toBeDefined();

      // 5. Call browse (exercises HTTP/mock path + audit logging)
      send({
        id: 4,
        method: "tools/call",
        params: { name: "mindvault_browse", arguments: {} },
      });
      const browseRes = await waitForResponse(4);
      expect(browseRes.result).toBeDefined();

      // 6. Call portfolio_health (exercises new #434 tool)
      send({
        id: 5,
        method: "tools/call",
        params: { name: "mindvault_portfolio_health", arguments: {} },
      });
      const healthRes = await waitForResponse(5);
      expect(healthRes.result).toBeDefined();

      // 7. Call unknown tool (exercises error path)
      send({
        id: 6,
        method: "tools/call",
        params: { name: "mindvault_nonexistent_tool", arguments: {} },
      });
      const errRes = await waitForResponse(6);
      expect((errRes.result as any)?.isError).toBe(true);

      // Close stdin and wait for clean shutdown
      const exitPromise = new Promise<number | null>((resolve) => {
        child.once("exit", (code) => resolve(code));
      });
      child.stdin.end();
      await Promise.race([
        exitPromise,
        new Promise<void>((resolve) =>
          setTimeout(() => {
            child.kill("SIGTERM");
            resolve();
          }, 5_000),
        ),
      ]);

      // Any trailing partial stdout buffer must be empty.
      expect(stdoutBuffer.trim()).toBe("");
      expect(receivedLines.length).toBeGreaterThanOrEqual(6);

      // EVERY single line emitted on stdout MUST parse as valid JSON-RPC 2.0.
      for (const line of receivedLines) {
        expect(
          isValidJsonRpcLine(line),
          `Non-JSON-RPC line leaked to stdout: ${JSON.stringify(line)}`,
        ).toBe(true);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 30_000);
});
