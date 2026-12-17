/**
 * MCP stdio protocol stream guard (#436).
 *
 * In MCP stdio mode, `process.stdout` is strictly reserved for newline-delimited
 * JSON-RPC 2.0 frames. Any stray `console.log`, `console.info`, `console.warn`,
 * or third-party SDK debug write to `stdout` breaks MCP clients (Claude Desktop,
 * Cursor, Windsurf) with JSON parse errors.
 *
 * This module must be imported FIRST in `mcp/src/index.ts` — before any SDK or
 * server factory initializes — so that:
 *
 *   1. `console.log`, `console.info`, `console.warn`, `console.debug`, and
 *      `console.dir` are redirected to `process.stderr` via the structured
 *      redacting `logger`.
 *   2. Direct non-JSON-RPC writes to `process.stdout.write` from third-party
 *      dependencies are intercepted and routed to `process.stderr` instead of
 *      corrupting the protocol stream.
 *
 * Auto-installs on module import outside Vitest (`!process.env.VITEST`). Under
 * Vitest, tests call {@link installStdioGuard} and {@link restoreStdioGuard}
 * explicitly.
 */

import { logger } from "./logger.js";

/** Validate that a parsed JSON value is a JSON-RPC 2.0 message object. */
export function isValidJsonRpcMessage(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.jsonrpc !== "2.0") return false;

  const hasMethod = typeof record.method === "string" && record.method.length > 0;
  const hasId =
    record.id === null || typeof record.id === "string" || typeof record.id === "number";
  const hasResult = "result" in record;
  const hasError =
    "error" in record &&
    typeof record.error === "object" &&
    record.error !== null &&
    !Array.isArray(record.error) &&
    typeof (record.error as Record<string, unknown>).code === "number" &&
    typeof (record.error as Record<string, unknown>).message === "string";

  // Request or notification
  if (hasMethod) return true;
  // Success or error response
  if (hasId && (hasResult || hasError) && !(hasResult && hasError)) return true;
  return false;
}

/**
 * Validate that a single non-empty stdout line is a valid JSON-RPC 2.0 frame
 * (single message object or non-empty JSON-RPC batch array).
 */
export function isValidJsonRpcLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return false;
  }
  if (Array.isArray(parsed)) {
    return parsed.length > 0 && parsed.every(isValidJsonRpcMessage);
  }
  return isValidJsonRpcMessage(parsed);
}

/**
 * Check whether an entire stdout write chunk consists exclusively of valid
 * newline-delimited JSON-RPC 2.0 frames.
 */
export function isValidJsonRpcPayload(chunk: string | Uint8Array): boolean {
  const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length === 0) return false;
  return lines.every(isValidJsonRpcLine);
}

interface SavedStdioOriginals {
  log: Console["log"];
  info: Console["info"];
  warn: Console["warn"];
  debug: Console["debug"];
  dir: Console["dir"];
  stdoutWrite: typeof process.stdout.write;
}

let savedOriginals: SavedStdioOriginals | null = null;

/** Whether the stdio guard is currently installed. */
export function isStdioGuardInstalled(): boolean {
  return savedOriginals !== null;
}

export interface InstallStdioGuardOptions {
  /** Also intercept direct `process.stdout.write` calls that are not valid JSON-RPC 2.0 frames. */
  guardStdoutWrite?: boolean;
}

/**
 * Install the stdio guard idempotently.
 *
 * Redirects `console.log`/`info`/`warn`/`debug`/`dir` to `process.stderr` via
 * `logger`, and (by default) intercepts stray non-JSON-RPC `process.stdout.write`
 * calls so only valid JSON-RPC 2.0 frames reach `stdout`.
 */
export function installStdioGuard(options: InstallStdioGuardOptions = {}): void {
  if (savedOriginals !== null) return;

  const guardStdoutWrite = options.guardStdoutWrite !== false;

  /* eslint-disable no-console */
  savedOriginals = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    debug: console.debug,
    dir: console.dir,
    stdoutWrite: process.stdout.write,
  };

  console.log = (...args: unknown[]) => logger.info(...args);
  console.info = (...args: unknown[]) => logger.info(...args);
  console.warn = (...args: unknown[]) => logger.warn(...args);
  console.debug = (...args: unknown[]) => logger.debug(...args);
  console.dir = (item?: unknown) => logger.debug(item);
  /* eslint-enable no-console */

  if (guardStdoutWrite) {
    const originalStdoutWrite = savedOriginals.stdoutWrite;
    const guardedWrite = function (
      this: NodeJS.WriteStream,
      chunk: string | Uint8Array,
      encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
      cb?: (err?: Error | null) => void,
    ): boolean {
      if (isValidJsonRpcPayload(chunk)) {
        return originalStdoutWrite.apply(
          this,
          arguments as unknown as Parameters<typeof process.stdout.write>,
        );
      }

      const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      const trimmed = text.replace(/\r?\n$/, "");
      if (trimmed.length > 0) {
        logger.warn("[stdout-guard] redirected non-JSON-RPC stdout write: %s", trimmed);
      }

      const callback = typeof encodingOrCb === "function" ? encodingOrCb : cb;
      if (typeof callback === "function") {
        callback(null);
      }
      return true;
    };

    process.stdout.write = guardedWrite as typeof process.stdout.write;
  }
}

/** Restore the original console and stdout methods (primarily for tests). */
export function restoreStdioGuard(): void {
  if (!savedOriginals) return;
  const originals = savedOriginals;
  savedOriginals = null;

  /* eslint-disable no-console */
  console.log = originals.log;
  console.info = originals.info;
  console.warn = originals.warn;
  console.debug = originals.debug;
  console.dir = originals.dir;
  /* eslint-enable no-console */
  process.stdout.write = originals.stdoutWrite;
}

// Auto-install before any SDK or server module initializes when running the
// actual MCP server entrypoint (never automatically during Vitest imports).
if (!process.env.VITEST) {
  installStdioGuard();
}
