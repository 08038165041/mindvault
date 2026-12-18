/**
 * Structured MCP tool execution tracing with W3C Trace Context propagation (#433).
 *
 * Bridges the tracing boundary between MCP tool invocations, outbound HTTP
 * requests (MindVault API, Horizon, Soroban RPC, x402 facilitator), and the
 * Express server's OpenTelemetry instrumentation (`server/src/tracing.ts`).
 *
 * Every tool call runs under a fresh `AsyncLocalStorage` trace context with a
 * 16-byte W3C `traceId` and 8-byte `spanId`. Outbound HTTP requests inherit
 * that `traceId`, create a child span linked via `parentSpanId`, and propagate
 * standard `traceparent` / `tracestate` headers alongside `x-correlation-id`.
 *
 * When `OTEL_EXPORTER_OTLP_ENDPOINT` (or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`)
 * is configured, finished spans are exported asynchronously as OTLP/JSON
 * `ExportTraceServiceRequest` payloads without ever writing to `stdout` or
 * failing the tool call.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import type { ResultWithMeta } from "./correlation.js";

/** Standard W3C Trace Context headers. */
export const TRACEPARENT_HEADER = "traceparent";
export const TRACESTATE_HEADER = "tracestate";

/** Keys under which trace identifiers travel in an MCP result's `_meta`. */
export const TRACE_ID_META_KEY = "mindvault/traceId";
export const SPAN_ID_META_KEY = "mindvault/spanId";

const W3C_TRACEPARENT_PATTERN = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const ALL_ZERO_TRACE_ID = "0".repeat(32);
const ALL_ZERO_SPAN_ID = "0".repeat(16);

export type SpanKind = "INTERNAL" | "CLIENT" | "SERVER";
export type SpanStatusCode = "UNSET" | "OK" | "ERROR";
export type SpanAttributes = Record<string, string | number | boolean>;

export interface TraceContext {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  /** Two-hex-character W3C trace flags (`"01"` = sampled, `"00"` = unsampled). */
  readonly traceFlags: string;
  /** Optional W3C `tracestate` vendor list (e.g. `mindvault=mv-...`). */
  readonly traceState?: string;
  /** Name of the active MCP tool invocation, when inside a tool call. */
  readonly toolName?: string;
}

export interface ParsedTraceparent {
  readonly version: "00";
  readonly traceId: string;
  readonly spanId: string;
  readonly traceFlags: string;
  readonly sampled: boolean;
}

export interface RecordedSpan {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly name: string;
  readonly kind: SpanKind;
  readonly startTimeUnixNano: string;
  readonly endTimeUnixNano: string;
  readonly status: {
    readonly code: SpanStatusCode;
    readonly message?: string;
  };
  readonly attributes: SpanAttributes;
}

export type SpanExporter = (spans: RecordedSpan[]) => void | Promise<void>;

/**
 * Storage for the active call's W3C trace context.
 *
 * Exported for tests only; use {@link runWithTraceContext} and
 * {@link currentTraceContext} in application code.
 */
export const traceStorage = new AsyncLocalStorage<TraceContext>();

let customSpanExporter: SpanExporter | null = null;

/** Register a custom span exporter (used by tests and embedding hosts). */
export function setSpanExporter(exporter: SpanExporter | null): void {
  customSpanExporter = exporter;
}

function bytesToHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

/** Generate a non-zero 32-hex-character W3C trace ID. */
export function newTraceId(random: (size: number) => Uint8Array = randomBytes): string {
  for (let attempt = 0; attempt < 4; attempt++) {
    const hex = bytesToHex(random(16));
    if (hex.length === 32 && hex !== ALL_ZERO_TRACE_ID) return hex;
  }
  return "00000000000000000000000000000001";
}

/** Generate a non-zero 16-hex-character W3C span ID. */
export function newSpanId(random: (size: number) => Uint8Array = randomBytes): string {
  for (let attempt = 0; attempt < 4; attempt++) {
    const hex = bytesToHex(random(8));
    if (hex.length === 16 && hex !== ALL_ZERO_SPAN_ID) return hex;
  }
  return "0000000000000001";
}

/** Format a W3C `traceparent` header (`00-<traceId>-<spanId>-<flags>`). */
export function formatTraceparent(
  ctx: Pick<TraceContext, "traceId" | "spanId" | "traceFlags">,
): string {
  return `00-${ctx.traceId}-${ctx.spanId}-${ctx.traceFlags}`;
}

/** Parse and validate a W3C `traceparent` header. Returns `null` if malformed. */
export function parseTraceparent(value: unknown): ParsedTraceparent | null {
  if (typeof value !== "string") return null;
  const match = W3C_TRACEPARENT_PATTERN.exec(value.trim());
  if (!match) return null;
  const [, traceId, spanId, traceFlags] = match;
  if (traceId === ALL_ZERO_TRACE_ID || spanId === ALL_ZERO_SPAN_ID) return null;
  const flagsByte = Number.parseInt(traceFlags, 16);
  return {
    version: "00",
    traceId,
    spanId,
    traceFlags,
    sampled: (flagsByte & 0x01) === 1,
  };
}

/** Whether a string is a valid W3C `traceparent` header value. */
export function isValidTraceparent(value: unknown): value is string {
  return parseTraceparent(value) !== null;
}

/**
 * Format a W3C `tracestate` header value from vendor entries, optionally
 * prepending to an existing tracestate list.
 */
export function buildTracestate(
  entries: Record<string, string | undefined>,
  existing?: string,
): string | undefined {
  const parts: string[] = [];
  const seenKeys = new Set<string>();

  for (const [rawKey, rawVal] of Object.entries(entries)) {
    if (!rawVal) continue;
    const key = rawKey.trim().toLowerCase();
    const val = rawVal.replace(/[,=\s]/g, "").trim();
    if (!key || !val) continue;
    seenKeys.add(key);
    parts.push(`${key}=${val}`);
  }

  if (existing && existing.trim().length > 0) {
    for (const member of existing.split(",")) {
      const trimmed = member.trim();
      if (!trimmed) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim().toLowerCase();
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        parts.push(trimmed);
      }
    }
  }

  return parts.length > 0 ? parts.join(",") : undefined;
}

/** Run `fn` with `ctx` as the active W3C trace context. */
export function runWithTraceContext<T>(ctx: TraceContext, fn: () => T): T {
  return traceStorage.run(ctx, fn);
}

export interface NewTraceOptions {
  toolName?: string;
  correlationId?: string;
  traceId?: string;
  spanId?: string;
  parentSpanId?: string;
  traceState?: string;
  sampled?: boolean;
}

/**
 * Create a fresh W3C trace context, run `fn` inside it, and pass the context
 * to the callback.
 */
export function withNewTraceContext<T>(
  fn: (ctx: TraceContext) => T,
  options: NewTraceOptions = {},
): T {
  const ctx: TraceContext = {
    traceId: options.traceId ?? newTraceId(),
    spanId: options.spanId ?? newSpanId(),
    ...(options.parentSpanId ? { parentSpanId: options.parentSpanId } : {}),
    traceFlags: options.sampled === false ? "00" : "01",
    traceState: buildTracestate({ mindvault: options.correlationId }, options.traceState),
    ...(options.toolName ? { toolName: options.toolName } : {}),
  };
  return runWithTraceContext(ctx, () => fn(ctx));
}

/** The active trace context, or `undefined` outside a traced call. */
export function currentTraceContext(): TraceContext | undefined {
  return traceStorage.getStore();
}

/** The active 32-hex W3C trace ID, or `undefined` outside a traced call. */
export function currentTraceId(): string | undefined {
  return traceStorage.getStore()?.traceId;
}

/** The active 16-hex W3C span ID, or `undefined` outside a traced call. */
export function currentSpanId(): string | undefined {
  return traceStorage.getStore()?.spanId;
}

/** The active W3C `traceparent` string, or `undefined` outside a traced call. */
export function currentTraceparent(): string | undefined {
  const ctx = traceStorage.getStore();
  return ctx ? formatTraceparent(ctx) : undefined;
}

function hasHeaderCaseInsensitive(existing: HeadersInit | undefined, name: string): boolean {
  if (!existing) return false;
  const target = name.toLowerCase();
  if (existing instanceof Headers) {
    return existing.has(target);
  }
  if (Array.isArray(existing)) {
    return existing.some(([k]) => k.toLowerCase() === target);
  }
  if (typeof existing === "object") {
    return Object.keys(existing).some((k) => k.toLowerCase() === target);
  }
  return false;
}

/**
 * Build W3C `traceparent` (and optional `tracestate`) headers for outbound HTTP
 * requests from the active trace context. Existing caller-supplied headers win.
 */
export function traceHeaders(
  existing?: Record<string, string> | HeadersInit,
  overrideSpanId?: string,
): Record<string, string> {
  const ctx = currentTraceContext();
  if (!ctx) return {};

  const out: Record<string, string> = {};
  if (!hasHeaderCaseInsensitive(existing, TRACEPARENT_HEADER)) {
    out[TRACEPARENT_HEADER] = formatTraceparent({
      traceId: ctx.traceId,
      spanId: overrideSpanId ?? ctx.spanId,
      traceFlags: ctx.traceFlags,
    });
  }
  if (ctx.traceState && !hasHeaderCaseInsensitive(existing, TRACESTATE_HEADER)) {
    out[TRACESTATE_HEADER] = ctx.traceState;
  }
  return out;
}

/** Attach `traceId` (and `spanId`) to an MCP result's `_meta` without modifying content. */
export function attachTraceContext<T extends ResultWithMeta>(
  result: T,
  ctx: TraceContext | undefined = currentTraceContext(),
): T {
  if (!ctx) return result;
  return {
    ...result,
    _meta: {
      ...(result._meta ?? {}),
      [TRACE_ID_META_KEY]: ctx.traceId,
      [SPAN_ID_META_KEY]: ctx.spanId,
    },
  };
}

/** Read `traceId` back off an MCP result's `_meta`, if present. */
export function traceIdOf(result: ResultWithMeta | null | undefined): string | undefined {
  const value = result?._meta?.[TRACE_ID_META_KEY];
  return typeof value === "string" ? value : undefined;
}

/** Human-quotable trace suffix appended to tool error text. */
export function traceSuffix(traceId: string | undefined = currentTraceId()): string {
  return traceId ? ` [trace: ${traceId}]` : "";
}

/**
 * Resolve the OTLP/HTTP trace endpoint from environment variables.
 *
 * Returns `undefined` when OTLP export is disabled (the default).
 */
export function otlpTraceEndpointFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const explicit = env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim();
  if (explicit) return explicit;
  const base = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  if (!base) return undefined;
  return base.endsWith("/v1/traces") ? base : `${base.replace(/\/+$/, "")}/v1/traces`;
}

/** Whether OTLP trace span export is active via environment or custom exporter. */
export function isOtlpTracingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return customSpanExporter !== null || otlpTraceEndpointFromEnv(env) !== undefined;
}

function nowUnixNano(): string {
  return (BigInt(Date.now()) * 1_000_000n).toString();
}

const OTLP_SPAN_KIND: Record<SpanKind, number> = {
  INTERNAL: 1,
  SERVER: 2,
  CLIENT: 3,
};

const OTLP_STATUS_CODE: Record<SpanStatusCode, number> = {
  UNSET: 0,
  OK: 1,
  ERROR: 2,
};

function otlpAttributes(attrs: SpanAttributes): Array<Record<string, unknown>> {
  return Object.entries(attrs).map(([key, value]) => {
    if (typeof value === "boolean") {
      return { key, value: { boolValue: value } };
    }
    if (typeof value === "number") {
      return Number.isInteger(value)
        ? { key, value: { intValue: String(value) } }
        : { key, value: { doubleValue: value } };
    }
    return { key, value: { stringValue: value } };
  });
}

/** Build an OTLP/JSON `ExportTraceServiceRequest` payload for finished spans. */
export function buildOtlpTraceExportPayload(
  spans: readonly RecordedSpan[],
  serviceName: string = process.env.OTEL_SERVICE_NAME ?? "mindvault-mcp",
): Record<string, unknown> {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: serviceName } },
            { key: "telemetry.sdk.name", value: { stringValue: "mindvault-mcp-tracing" } },
          ],
        },
        scopeSpans: [
          {
            scope: { name: "mindvault-mcp", version: "1.0.0" },
            spans: spans.map((span) => ({
              traceId: span.traceId,
              spanId: span.spanId,
              ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
              name: span.name,
              kind: OTLP_SPAN_KIND[span.kind],
              startTimeUnixNano: span.startTimeUnixNano,
              endTimeUnixNano: span.endTimeUnixNano,
              attributes: otlpAttributes(span.attributes),
              status: {
                code: OTLP_STATUS_CODE[span.status.code],
                ...(span.status.message ? { message: span.status.message } : {}),
              },
            })),
          },
        ],
      },
    ],
  };
}

function exportSpanFireAndForget(span: RecordedSpan): void {
  if (customSpanExporter) {
    try {
      const maybePromise = customSpanExporter([span]);
      if (maybePromise && typeof (maybePromise as Promise<void>).catch === "function") {
        (maybePromise as Promise<void>).catch(() => undefined);
      }
    } catch {
      // Exporting telemetry must never fail a tool invocation.
    }
    return;
  }

  const endpoint = otlpTraceEndpointFromEnv(process.env);
  if (!endpoint || typeof globalThis.fetch !== "function") return;

  const body = JSON.stringify(buildOtlpTraceExportPayload([span]));
  globalThis
    .fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    })
    .catch(() => undefined);
}

export interface TracedSpanOptions {
  name: string;
  kind?: SpanKind;
  attributes?: SpanAttributes;
  toolName?: string;
  correlationId?: string;
  /** Force a fresh root trace instead of linking to an ambient parent span. */
  root?: boolean;
  traceId?: string;
  spanId?: string;
  traceState?: string;
}

/**
 * Execute an async operation inside a W3C-traced span.
 *
 * When a parent trace context is already active (and `root` is not set), the
 * new span inherits the parent's `traceId` and sets `parentSpanId` to the
 * parent's `spanId`, linking MCP tool spans to child HTTP and Soroban RPC
 * spans automatically.
 */
export async function withTracedSpan<T>(
  options: TracedSpanOptions,
  fn: (
    ctx: TraceContext,
    setAttribute: (key: string, value: string | number | boolean) => void,
  ) => Promise<T>,
): Promise<T> {
  const parent = options.root ? undefined : currentTraceContext();
  const traceId = options.traceId ?? parent?.traceId ?? newTraceId();
  const spanId = options.spanId ?? newSpanId();
  const parentSpanId = parent?.spanId;
  const traceFlags = parent?.traceFlags ?? "01";
  const traceState =
    buildTracestate(
      { mindvault: options.correlationId },
      options.traceState ?? parent?.traceState,
    ) ?? parent?.traceState;
  const toolName = options.toolName ?? parent?.toolName;

  const ctx: TraceContext = {
    traceId,
    spanId,
    ...(parentSpanId ? { parentSpanId } : {}),
    traceFlags,
    ...(traceState ? { traceState } : {}),
    ...(toolName ? { toolName } : {}),
  };

  const attributes: SpanAttributes = { ...(options.attributes ?? {}) };
  if (toolName && attributes["mcp.tool.name"] === undefined) {
    attributes["mcp.tool.name"] = toolName;
  }
  const setAttribute = (key: string, value: string | number | boolean) => {
    attributes[key] = value;
  };

  const startTimeUnixNano = nowUnixNano();
  const shouldExport = isOtlpTracingEnabled();

  return runWithTraceContext(ctx, async () => {
    try {
      const result = await fn(ctx, setAttribute);
      if (shouldExport) {
        exportSpanFireAndForget({
          traceId,
          spanId,
          ...(parentSpanId ? { parentSpanId } : {}),
          name: options.name,
          kind: options.kind ?? "INTERNAL",
          startTimeUnixNano,
          endTimeUnixNano: nowUnixNano(),
          status: { code: "OK" },
          attributes,
        });
      }
      return result;
    } catch (error) {
      if (shouldExport) {
        exportSpanFireAndForget({
          traceId,
          spanId,
          ...(parentSpanId ? { parentSpanId } : {}),
          name: options.name,
          kind: options.kind ?? "INTERNAL",
          startTimeUnixNano,
          endTimeUnixNano: nowUnixNano(),
          status: {
            code: "ERROR",
            message: error instanceof Error ? error.message : String(error),
          },
          attributes,
        });
      }
      throw error;
    }
  });
}
