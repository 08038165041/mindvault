/**
 * Unit tests for structured MCP tool execution tracing and W3C traceparent
 * propagation (#433).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CORRELATION_HEADER,
  CORRELATION_ID_HEADER,
  correlationHeaders,
  runWithCorrelationId,
} from "./correlation.js";
import {
  SPAN_ID_META_KEY,
  TRACEPARENT_HEADER,
  TRACESTATE_HEADER,
  TRACE_ID_META_KEY,
  attachTraceContext,
  buildOtlpTraceExportPayload,
  buildTracestate,
  currentSpanId,
  currentTraceContext,
  currentTraceId,
  formatTraceparent,
  isValidTraceparent,
  newSpanId,
  newTraceId,
  otlpTraceEndpointFromEnv,
  parseTraceparent,
  runWithTraceContext,
  setSpanExporter,
  traceHeaders,
  traceIdOf,
  traceSuffix,
  withNewTraceContext,
  withTracedSpan,
  type RecordedSpan,
} from "./tracing.js";
import {
  logNetworkRequest,
  logToolError,
  logToolStart,
  logToolSuccess,
  setAuditLogEnabled,
} from "./auditLog.js";
import { mapHttpError, troubleshootingHint } from "./errorMapping.js";
import { fetchWithTimeout } from "./httpTimeout.js";
import { withRetry, type RetryPolicy } from "./retry.js";

afterEach(() => {
  setSpanExporter(null);
  setAuditLogEnabled(false);
  vi.restoreAllMocks();
});

function captureAuditEntries(): any[] {
  const entries: any[] = [];
  vi.spyOn(console, "error").mockImplementation((line: unknown) => {
    try {
      entries.push(JSON.parse(String(line)));
    } catch {
      // Ignore non-JSON stderr output.
    }
  });
  return entries;
}

describe("W3C traceparent generation and validation (#433)", () => {
  it("generates valid non-zero 32-hex trace IDs and 16-hex span IDs", () => {
    const traceId = newTraceId();
    const spanId = newSpanId();
    expect(traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(traceId).not.toBe("0".repeat(32));
    expect(spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(spanId).not.toBe("0".repeat(16));
  });

  it("never returns an all-zero trace or span ID even if RNG returns zeros", () => {
    const zeroRng = (size: number) => new Uint8Array(size);
    expect(newTraceId(zeroRng)).not.toBe("0".repeat(32));
    expect(newSpanId(zeroRng)).not.toBe("0".repeat(16));
  });

  it("formats and round-trips valid W3C traceparent headers", () => {
    const header = formatTraceparent({
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      spanId: "00f067aa0ba902b7",
      traceFlags: "01",
    });
    expect(header).toBe("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01");
    expect(isValidTraceparent(header)).toBe(true);
    expect(parseTraceparent(header)).toEqual({
      version: "00",
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      spanId: "00f067aa0ba902b7",
      traceFlags: "01",
      sampled: true,
    });
  });

  it.each([
    "",
    "invalid",
    "01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    `00-${"0".repeat(32)}-00f067aa0ba902b7-01`,
    `00-4bf92f3577b34da6a3ce929d0e0e4736-${"0".repeat(16)}-01`,
    "00-4BF92F3577B34DA6A3CE929D0E0E4736-00f067aa0ba902b7-01",
    null,
    undefined,
  ])("rejects malformed traceparent %s", (candidate) => {
    expect(isValidTraceparent(candidate)).toBe(false);
    expect(parseTraceparent(candidate)).toBeNull();
  });

  it("builds tracestate combining mindvault correlation ID and existing vendor entries", () => {
    const state = buildTracestate({ mindvault: "mv-abc-0001" }, "vendor=xyz,mindvault=old");
    expect(state).toBe("mindvault=mv-abc-0001,vendor=xyz");
  });
});

describe("header propagation and span linking across retries (#433)", () => {
  it("propagates traceparent, tracestate, x-request-id, and x-correlation-id together", () => {
    runWithCorrelationId("mv-prop-0001", () => {
      withNewTraceContext(
        (ctx) => {
          const headers = correlationHeaders();
          expect(headers[CORRELATION_HEADER]).toBe("mv-prop-0001");
          expect(headers[CORRELATION_ID_HEADER]).toBe("mv-prop-0001");
          expect(headers[TRACEPARENT_HEADER]).toBe(formatTraceparent(ctx));
          expect(headers[TRACESTATE_HEADER]).toBe("mindvault=mv-prop-0001");
        },
        { correlationId: "mv-prop-0001" },
      );
    });
  });

  it("preserves explicit caller traceparent header when already supplied", () => {
    const custom = "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01";
    withNewTraceContext(() => {
      const headers = traceHeaders({ Traceparent: custom });
      expect(headers[TRACEPARENT_HEADER]).toBeUndefined();
    });
  });

  it("propagates the same traceId across HTTP retries with linked child spans", async () => {
    const exported: RecordedSpan[] = [];
    setSpanExporter((spans) => {
      exported.push(...spans);
    });

    const seenHeaders: Array<Record<string, string>> = [];
    let attempt = 0;
    const flakyFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      attempt += 1;
      seenHeaders.push({ ...((init?.headers as Record<string, string>) ?? {}) });
      if (attempt < 3) {
        return new Response(JSON.stringify({ error: "retry" }), { status: 503 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    const policy: RetryPolicy = { attempts: 3, baseDelayMs: 0, maxDelayMs: 0 };

    let rootTraceId = "";
    let rootSpanId = "";

    await runWithCorrelationId("mv-retry-0001", async () => {
      await withTracedSpan(
        {
          name: "mcp.tool.mindvault_browse",
          kind: "SERVER",
          toolName: "mindvault_browse",
          correlationId: "mv-retry-0001",
          root: true,
        },
        async (rootCtx) => {
          rootTraceId = rootCtx.traceId;
          rootSpanId = rootCtx.spanId;

          const res = await withRetry(
            () => fetchWithTimeout(flakyFetch, "https://api.example/resources", {}, "http", 5_000),
            {
              policy,
              label: "GET /resources",
              shouldRetryResult: (r) => r.status === 503,
            },
          );
          expect(res.status).toBe(200);
        },
      );
    });

    expect(seenHeaders).toHaveLength(3);
    const childSpanIds = new Set<string>();
    for (const headers of seenHeaders) {
      expect(headers[CORRELATION_ID_HEADER]).toBe("mv-retry-0001");
      const parsed = parseTraceparent(headers[TRACEPARENT_HEADER]);
      expect(parsed).not.toBeNull();
      expect(parsed?.traceId).toBe(rootTraceId);
      expect(parsed?.spanId).not.toBe(rootSpanId);
      childSpanIds.add(parsed!.spanId);
    }
    expect(childSpanIds.size).toBe(3);

    const httpSpans = exported.filter((s) => s.name === "http.http");
    const toolSpans = exported.filter((s) => s.name === "mcp.tool.mindvault_browse");
    expect(httpSpans).toHaveLength(3);
    expect(toolSpans).toHaveLength(1);
    for (const span of httpSpans) {
      expect(span.traceId).toBe(rootTraceId);
      expect(span.parentSpanId).toBe(rootSpanId);
      expect(span.kind).toBe("CLIENT");
    }

    const payload = buildOtlpTraceExportPayload(exported, "mindvault-mcp") as any;
    expect(payload.resourceSpans[0].scopeSpans[0].spans).toHaveLength(4);
  });

  it("links parent MCP tool span to child Soroban RPC calls", async () => {
    const exported: RecordedSpan[] = [];
    setSpanExporter((spans) => {
      exported.push(...spans);
    });

    const rpcFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers as Record<string, string>) ?? {};
      expect(isValidTraceparent(headers[TRACEPARENT_HEADER])).toBe(true);
      return new Response(JSON.stringify({ result: { status: "SUCCESS" } }), { status: 200 });
    }) as unknown as typeof fetch;

    await withTracedSpan(
      { name: "mcp.tool.mindvault_tx_status", kind: "SERVER", root: true },
      async (toolCtx) => {
        await fetchWithTimeout(
          rpcFetch,
          "https://soroban-testnet.stellar.org",
          { method: "POST", body: "{}" },
          "soroban",
          5_000,
        );
        expect(currentTraceId()).toBe(toolCtx.traceId);
        expect(currentSpanId()).toBe(toolCtx.spanId);
      },
    );

    const sorobanSpan = exported.find((s) => s.name === "soroban.rpc");
    const toolSpan = exported.find((s) => s.name === "mcp.tool.mindvault_tx_status");
    expect(sorobanSpan).toBeDefined();
    expect(toolSpan).toBeDefined();
    expect(sorobanSpan?.traceId).toBe(toolSpan?.traceId);
    expect(sorobanSpan?.parentSpanId).toBe(toolSpan?.spanId);
  });
});

describe("auditLog and error response traceId integration (#433)", () => {
  it("stamps traceId and spanId on audit log entries for both successful and failed tool calls", () => {
    const entries = captureAuditEntries();
    setAuditLogEnabled(true);

    runWithCorrelationId("mv-audit-trace-1", () => {
      runWithTraceContext(
        {
          traceId: "11111111111111111111111111111111",
          spanId: "2222222222222222",
          traceFlags: "01",
          toolName: "mindvault_buy",
        },
        () => {
          logToolStart("mindvault_buy", { resourceId: "res-1" });
          logNetworkRequest("GET", "https://api.example/resources/res-1", "api", 200, 15);
          logToolSuccess("mindvault_buy", 42, { resourceId: "res-1" });
          logToolError("mindvault_buy", 55, new Error("payment declined"), {
            resourceId: "res-1",
            errorCategory: "payment",
            httpStatus: 402,
          });
        },
      );
    });

    expect(entries).toHaveLength(4);
    for (const entry of entries) {
      expect(entry.traceId).toBe("11111111111111111111111111111111");
      expect(entry.spanId).toBe("2222222222222222");
      expect(entry.correlationId).toBe("mv-audit-trace-1");
    }
  });

  it("attaches traceId to MCP result _meta and troubleshootingHint errors", () => {
    const ctx = {
      traceId: "abcdef0123456789abcdef0123456789",
      spanId: "0123456789abcdef",
      traceFlags: "01",
    };

    const result = attachTraceContext({ content: [] }, ctx);
    expect(result._meta?.[TRACE_ID_META_KEY]).toBe(ctx.traceId);
    expect(result._meta?.[SPAN_ID_META_KEY]).toBe(ctx.spanId);
    expect(traceIdOf(result)).toBe(ctx.traceId);
    expect(traceSuffix(ctx.traceId)).toBe(` [trace: ${ctx.traceId}]`);

    runWithTraceContext(ctx, () => {
      expect(currentTraceContext()?.traceId).toBe(ctx.traceId);
      const hint = troubleshootingHint(
        mapHttpError({
          operation: "Browse failed",
          source: "api",
          status: 503,
          data: { error: "unavailable" },
        }),
      );
      expect(hint.traceId).toBe(ctx.traceId);
    });
  });

  it("normalizes OTLP endpoint environment variables", () => {
    expect(otlpTraceEndpointFromEnv({})).toBeUndefined();
    expect(otlpTraceEndpointFromEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:4318" })).toBe(
      "http://localhost:4318/v1/traces",
    );
    expect(
      otlpTraceEndpointFromEnv({
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://collector:4318/custom/traces",
      }),
    ).toBe("http://collector:4318/custom/traces");
  });
});
