import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockCreate } = vi.hoisted(() => ({ mockCreate: vi.fn() }));

vi.mock("openai", () => ({
  default: class {
    chat = { completions: { create: mockCreate } };
  },
}));

vi.mock("../config.js", () => ({
  config: {
    OPENROUTER_API_KEY: "test-key",
    OPENROUTER_MODEL: "anthropic/claude-sonnet-4",
    VERIFICATION_PROMPT_COST_PER_1M: 3,
    VERIFICATION_COMPLETION_COST_PER_1M: 15,
    VERIFICATION_TIMEOUT_MS: 50,
    VERIFICATION_MAX_RETRIES: 2,
    VERIFICATION_RETRY_BASE_MS: 5,
    VERIFICATION_CIRCUIT_FAILURE_THRESHOLD: 2,
    VERIFICATION_CIRCUIT_RESET_MS: 1000,
  },
}));

const {
  checkOriginality,
  estimateCostUsd,
  parseVerificationModelOutput,
  isTransientOpenRouterError,
  OpenRouterCircuitBreaker,
  openRouterBreaker,
  VerificationServiceError,
  MAX_VERIFICATION_FLAGS,
  MAX_VERIFICATION_FLAG_LENGTH,
  ZERO_USAGE,
} = await import("./verificationService.js");
const { metricsRegistry } = await import("../lib/metrics.js");

describe("verificationService resilience, schema validation, and metrics (#357)", () => {
  beforeEach(() => {
    mockCreate.mockReset();
    openRouterBreaker.reset();
  });

  it("aborts slow OpenRouter requests within timeout and throws 504 VerificationServiceError", async () => {
    let seenSignal: AbortSignal | undefined;
    mockCreate.mockImplementation((_body: unknown, opts?: { signal?: AbortSignal }) => {
      seenSignal = opts?.signal;
      return new Promise(() => {
        // intentionally never resolves
      });
    });

    await expect(
      checkOriginality("Slow request test", "text", {
        timeoutMs: 25,
        maxRetries: 0,
      }),
    ).rejects.toMatchObject({
      name: "VerificationServiceError",
      statusCode: 504,
      code: "verification_timeout",
    });

    expect(seenSignal?.aborted).toBe(true);
  });

  it("retries transient 429 and 5xx errors with jitter and succeeds on recovery", async () => {
    const sleepCalls: number[] = [];
    mockCreate
      .mockRejectedValueOnce(Object.assign(new Error("Rate limited"), { status: 429 }))
      .mockRejectedValueOnce(Object.assign(new Error("Bad Gateway"), { status: 502 }))
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              content: JSON.stringify({
                is_original: true,
                confidence: 0.92,
                flags: ["Verified after retry"],
              }),
            },
          },
        ],
        usage: { prompt_tokens: 100_000, completion_tokens: 20_000 },
      });

    const result = await checkOriginality("Valid resource listing", "text", {
      maxRetries: 2,
      retryBaseMs: 10,
      sleepFn: async (ms) => {
        sleepCalls.push(ms);
      },
    });

    expect(mockCreate).toHaveBeenCalledTimes(3);
    expect(sleepCalls).toHaveLength(2);
    expect(result.isOriginal).toBe(true);
    expect(result.confidence).toBe(0.92);
    expect(result.flags).toEqual(["Verified after retry"]);
    // 0.1M * $3 + 0.02M * $15 = $0.30 + $0.30 = $0.60
    expect(result.usage.estimatedCostUsd).toBe(0.6);
  });

  it("does not retry non-transient 4xx errors", async () => {
    const badRequestErr = Object.assign(new Error("Bad Request"), { status: 400 });
    expect(isTransientOpenRouterError(badRequestErr)).toBe(false);
    expect(
      isTransientOpenRouterError(Object.assign(new Error("Rate limit"), { status: 429 })),
    ).toBe(true);
    expect(
      isTransientOpenRouterError(Object.assign(new Error("Server error"), { status: 503 })),
    ).toBe(true);

    mockCreate.mockRejectedValue(badRequestErr);

    await expect(
      checkOriginality("Bad request", "text", {
        maxRetries: 2,
        sleepFn: async () => undefined,
      }),
    ).rejects.toBeInstanceOf(VerificationServiceError);

    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it("opens circuit breaker after consecutive failures and recovers after reset timeout", async () => {
    let nowMs = 1_000;
    const breaker = new OpenRouterCircuitBreaker({
      failureThreshold: 2,
      resetTimeoutMs: 5_000,
      now: () => nowMs,
    });

    mockCreate.mockRejectedValue(Object.assign(new Error("Upstream down"), { status: 503 }));

    await expect(
      checkOriginality("attempt 1", "text", { maxRetries: 0, breaker }),
    ).rejects.toMatchObject({ statusCode: 503, code: "verification_unavailable" });
    expect(breaker.getState()).toBe("closed");

    await expect(
      checkOriginality("attempt 2", "text", { maxRetries: 0, breaker }),
    ).rejects.toMatchObject({ statusCode: 503, code: "verification_unavailable" });
    expect(breaker.getState()).toBe("open");

    // Fails fast without calling OpenRouter while circuit is open
    mockCreate.mockClear();
    await expect(
      checkOriginality("attempt 3", "text", { maxRetries: 0, breaker }),
    ).rejects.toMatchObject({ statusCode: 503, code: "verification_circuit_open" });
    expect(mockCreate).not.toHaveBeenCalled();

    // Advance past reset window -> half-open probe succeeds -> closed
    nowMs += 5_001;
    expect(breaker.getState()).toBe("half-open");

    mockCreate.mockResolvedValueOnce({
      choices: [{ message: { content: '{"is_original":true,"confidence":0.85,"flags":[]}' } }],
      usage: { prompt_tokens: 1000, completion_tokens: 500 },
    });

    const recovered = await checkOriginality("probe", "text", { maxRetries: 0, breaker });
    expect(recovered.isOriginal).toBe(true);
    expect(breaker.getState()).toBe("closed");
  });

  it("validates structured JSON output and falls back cleanly on malformed or out-of-range responses", () => {
    // Non-JSON text
    const badJson = parseVerificationModelOutput("not json at all", ZERO_USAGE);
    expect(badJson).toEqual({
      isOriginal: false,
      confidence: 0,
      flags: ["Failed to parse verification response"],
      usage: ZERO_USAGE,
    });

    // Confidence out of [0, 1] range
    const outOfRange = parseVerificationModelOutput(
      JSON.stringify({ is_original: true, confidence: 1.5, flags: [] }),
      ZERO_USAGE,
    );
    expect(outOfRange.isOriginal).toBe(false);
    expect(outOfRange.confidence).toBe(0);
    expect(outOfRange.flags).toEqual(["Verification response failed schema validation"]);

    // Wrong boolean type
    const badBool = parseVerificationModelOutput(
      JSON.stringify({ is_original: "yes", confidence: 0.8, flags: [] }),
      ZERO_USAGE,
    );
    expect(badBool.isOriginal).toBe(false);

    // Too many flags
    const tooManyFlags = parseVerificationModelOutput(
      JSON.stringify({
        is_original: true,
        confidence: 0.8,
        flags: Array.from({ length: MAX_VERIFICATION_FLAGS + 1 }, (_, i) => `flag ${i}`),
      }),
      ZERO_USAGE,
    );
    expect(tooManyFlags.isOriginal).toBe(false);

    // Flag string exceeding max length
    const longFlag = parseVerificationModelOutput(
      JSON.stringify({
        is_original: true,
        confidence: 0.8,
        flags: ["a".repeat(MAX_VERIFICATION_FLAG_LENGTH + 1)],
      }),
      ZERO_USAGE,
    );
    expect(longFlag.isOriginal).toBe(false);

    // Markdown fenced JSON with valid camelCase isOriginal
    const fenced = parseVerificationModelOutput(
      '```json\n{"isOriginal": true, "confidence": 0.75, "flags": ["Legitimate resource"]}\n```',
      ZERO_USAGE,
    );
    expect(fenced).toEqual({
      isOriginal: true,
      confidence: 0.75,
      flags: ["Legitimate resource"],
      usage: ZERO_USAGE,
    });
  });

  it("estimates token costs accurately and records OpenRouter Prometheus metrics", async () => {
    expect(estimateCostUsd(250_000, 50_000)).toBe(1.5);
    expect(estimateCostUsd(1_234, 567)).toBe(0.012207);

    mockCreate.mockResolvedValueOnce({
      choices: [{ message: { content: '{"is_original":true,"confidence":0.9,"flags":[]}' } }],
      usage: { prompt_tokens: 100_000, completion_tokens: 10_000 },
    });

    await checkOriginality("Metrics verification listing", "text");
    const metricsOutput = await metricsRegistry.metrics();

    expect(metricsOutput).toContain("openrouter_request_duration_seconds");
    expect(metricsOutput).toContain("openrouter_spend_usd_total");
    expect(metricsOutput).toContain("openrouter_circuit_state");
    expect(metricsOutput).toContain("openrouter_requests_total");
  });
});
