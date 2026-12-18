import OpenAI from "openai";
import { z } from "zod/v4";
import { config } from "../config.js";
import {
  openrouterCircuitState,
  openrouterLatencySeconds,
  openrouterRequestsTotal,
  openrouterSpendUsdTotal,
} from "../lib/metrics.js";
import {
  VerificationServiceError,
  isVerificationServiceError,
  type VerificationServiceErrorCode,
} from "../lib/verificationErrors.js";

export { VerificationServiceError, isVerificationServiceError, type VerificationServiceErrorCode };

const OpenAIClient = (OpenAI as any).default || OpenAI;

const client = new OpenAIClient({
  baseURL: "https://openrouter.ai/api/v1",
  apiKey: config.OPENROUTER_API_KEY,
});

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  // Estimated spend for this call in USD, derived from the configured per-token
  // pricing for the active OpenRouter model (#283).
  estimatedCostUsd: number;
}

export interface VerificationResult {
  isOriginal: boolean;
  confidence: number;
  flags: string[];
  usage: TokenUsage;
}

const ZERO_USAGE: TokenUsage = {
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
  estimatedCostUsd: 0,
};

/** Maximum number of flags and maximum characters per flag accepted from the model. */
export const MAX_VERIFICATION_FLAGS = 20;
export const MAX_VERIFICATION_FLAG_LENGTH = 500;

/**
 * Strict Zod schema validating the LLM's structured JSON payload (#357).
 * Accepts `is_original` (the prompt's JSON key) or `isOriginal`, clamps/validates
 * `confidence` strictly within `[0, 1]`, and bounds `flags` count and item length.
 */
export const rawVerificationPayloadSchema = z
  .object({
    is_original: z.boolean().optional(),
    isOriginal: z.boolean().optional(),
    confidence: z.number().finite().min(0).max(1),
    flags: z
      .array(z.string().trim().min(1).max(MAX_VERIFICATION_FLAG_LENGTH))
      .max(MAX_VERIFICATION_FLAGS),
  })
  .superRefine((data, ctx) => {
    if (typeof data.is_original !== "boolean" && typeof data.isOriginal !== "boolean") {
      ctx.addIssue({
        code: "custom",
        message: "Missing boolean is_original field",
        path: ["is_original"],
      });
    }
  });

export const verificationResultSchema = z.object({
  isOriginal: z.boolean(),
  confidence: z.number().finite().min(0).max(1),
  flags: z.array(z.string().max(MAX_VERIFICATION_FLAG_LENGTH)).max(MAX_VERIFICATION_FLAGS),
});

export type CircuitState = "closed" | "open" | "half-open";

export interface CircuitBreakerOptions {
  failureThreshold?: number;
  resetTimeoutMs?: number;
  now?: () => number;
}

const CIRCUIT_STATE_VALUE: Record<CircuitState, number> = {
  closed: 0,
  "half-open": 1,
  open: 2,
};

/**
 * Simple three-state circuit breaker for OpenRouter upstream calls.
 */
export class OpenRouterCircuitBreaker {
  private state: CircuitState = "closed";
  private consecutiveFailures = 0;
  private openedAtMs = 0;
  private readonly getFailureThreshold: () => number;
  private readonly getResetTimeoutMs: () => number;
  private readonly now: () => number;

  constructor(options: CircuitBreakerOptions = {}) {
    this.getFailureThreshold = () =>
      options.failureThreshold ?? config.VERIFICATION_CIRCUIT_FAILURE_THRESHOLD ?? 5;
    this.getResetTimeoutMs = () =>
      options.resetTimeoutMs ?? config.VERIFICATION_CIRCUIT_RESET_MS ?? 30_000;
    this.now = options.now ?? (() => Date.now());
  }

  getState(): CircuitState {
    if (this.state === "open" && this.now() - this.openedAtMs >= this.getResetTimeoutMs()) {
      this.transitionTo("half-open");
    }
    return this.state;
  }

  canExecute(): boolean {
    const current = this.getState();
    return current === "closed" || current === "half-open";
  }

  recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.transitionTo("closed");
  }

  recordFailure(): void {
    this.consecutiveFailures += 1;
    if (this.state === "half-open" || this.consecutiveFailures >= this.getFailureThreshold()) {
      this.openedAtMs = this.now();
      this.transitionTo("open");
    }
  }

  reset(): void {
    this.consecutiveFailures = 0;
    this.openedAtMs = 0;
    this.transitionTo("closed");
  }

  private transitionTo(next: CircuitState): void {
    this.state = next;
    openrouterCircuitState.set(CIRCUIT_STATE_VALUE[next]);
  }
}

export const openRouterBreaker = new OpenRouterCircuitBreaker();

/** Estimate the USD cost of a verification from its prompt/completion tokens. */
export function estimateCostUsd(promptTokens: number, completionTokens: number): number {
  const cost =
    (promptTokens / 1_000_000) * config.VERIFICATION_PROMPT_COST_PER_1M +
    (completionTokens / 1_000_000) * config.VERIFICATION_COMPLETION_COST_PER_1M;
  // Avoid noisy floating point tails; sub-cent precision is plenty here.
  return Number(cost.toFixed(8));
}

function toUsage(
  raw: { prompt_tokens?: number; completion_tokens?: number } | undefined,
): TokenUsage {
  const promptTokens = raw?.prompt_tokens ?? 0;
  const completionTokens = raw?.completion_tokens ?? 0;
  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    estimatedCostUsd: estimateCostUsd(promptTokens, completionTokens),
  };
}

function getHttpStatus(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  const record = err as Record<string, unknown>;
  if (typeof record.status === "number") return record.status;
  if (typeof record.statusCode === "number") return record.statusCode;
  if (record.response && typeof record.response === "object") {
    const respStatus = (record.response as Record<string, unknown>).status;
    if (typeof respStatus === "number") return respStatus;
  }
  return undefined;
}

export function isAbortOrTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const record = err as Record<string, unknown>;
  const name = typeof record.name === "string" ? record.name : "";
  const code = typeof record.code === "string" ? record.code : "";
  return (
    name === "AbortError" ||
    name === "TimeoutError" ||
    name === "APIUserAbortError" ||
    code === "ETIMEDOUT" ||
    code === "UND_ERR_HEADERS_TIMEOUT" ||
    code === "UND_ERR_BODY_TIMEOUT"
  );
}

/**
 * Retry only transient rate-limit (429), 5xx, timeout, or transport errors.
 * Non-transient 4xx errors (400, 401, 403, 404, 422) fail immediately.
 */
export function isTransientOpenRouterError(err: unknown): boolean {
  if (isAbortOrTimeoutError(err)) return true;

  const status = getHttpStatus(err);
  if (status !== undefined) {
    return status === 429 || (status >= 500 && status <= 599);
  }

  if (err && typeof err === "object") {
    const code = (err as Record<string, unknown>).code;
    if (
      typeof code === "string" &&
      ["ECONNRESET", "ECONNREFUSED", "EAI_AGAIN", "ENOTFOUND", "EPIPE"].includes(code)
    ) {
      return true;
    }
    const message = (err as Record<string, unknown>).message;
    if (typeof message === "string" && /network|fetch|socket|timeout/i.test(message)) {
      return true;
    }
  }

  return false;
}

function computeJitteredBackoffMs(attempt: number, baseMs: number): number {
  const exponential = baseMs * 2 ** attempt;
  const jitterFactor = 0.5 + Math.random() * 0.5;
  return Math.round(exponential * jitterFactor);
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Parse and strictly validate the model's JSON text against `rawVerificationPayloadSchema`.
 * Returns a clean rejection fallback on malformed JSON or out-of-range fields without throwing.
 */
export function parseVerificationModelOutput(
  text: string | undefined,
  usage: TokenUsage,
): VerificationResult {
  if (!text) {
    return {
      isOriginal: false,
      confidence: 0,
      flags: ["No response from verification model"],
      usage,
    };
  }

  let parsedJson: unknown;
  try {
    const cleaned = text
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();
    parsedJson = JSON.parse(cleaned);
  } catch {
    return {
      isOriginal: false,
      confidence: 0,
      flags: ["Failed to parse verification response"],
      usage,
    };
  }

  const validated = rawVerificationPayloadSchema.safeParse(parsedJson);
  if (!validated.success) {
    return {
      isOriginal: false,
      confidence: 0,
      flags: ["Verification response failed schema validation"],
      usage,
    };
  }

  const isOriginal =
    typeof validated.data.is_original === "boolean"
      ? validated.data.is_original
      : Boolean(validated.data.isOriginal);

  return {
    isOriginal,
    confidence: validated.data.confidence,
    flags: validated.data.flags,
    usage,
  };
}

export interface CheckOriginalityOptions {
  timeoutMs?: number;
  maxRetries?: number;
  retryBaseMs?: number;
  breaker?: OpenRouterCircuitBreaker;
  sleepFn?: (ms: number) => Promise<void>;
}

export async function checkOriginality(
  content: string,
  resourceType: string,
  options: CheckOriginalityOptions = {},
): Promise<VerificationResult> {
  const breaker = options.breaker ?? openRouterBreaker;
  const timeoutMs = options.timeoutMs ?? config.VERIFICATION_TIMEOUT_MS ?? 15_000;
  const maxRetries = options.maxRetries ?? config.VERIFICATION_MAX_RETRIES ?? 2;
  const retryBaseMs = options.retryBaseMs ?? config.VERIFICATION_RETRY_BASE_MS ?? 250;
  const sleepFn = options.sleepFn ?? sleep;
  const model = config.OPENROUTER_MODEL;

  if (!breaker.canExecute()) {
    openrouterRequestsTotal.inc({ model, outcome: "circuit_open" });
    throw new VerificationServiceError(
      "AI verification service is temporarily unavailable (circuit breaker open)",
      503,
      "verification_circuit_open",
      {
        retryAfterSeconds: Math.max(
          1,
          Math.ceil((config.VERIFICATION_CIRCUIT_RESET_MS ?? 30_000) / 1000),
        ),
      },
    );
  }

  const startMs = Date.now();
  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const timeoutErr = Object.assign(
          new Error(`OpenRouter request timed out after ${timeoutMs}ms`),
          { name: "TimeoutError" },
        );
        controller.abort(timeoutErr);
        reject(timeoutErr);
      }, timeoutMs);
    });

    const requestPromise = Promise.resolve().then(() =>
      client.chat.completions.create(
        {
          model,
          max_tokens: 1024,
          response_format: { type: "json_object" },
          messages: [
            {
              role: "system",
              content: `You are a content verification agent for a digital marketplace called MindVault. Your job is to verify that submitted content metadata (title, description, and resource reference) represents a legitimate digital resource that a creator would sell.

You are NOT judging the full content — you are reviewing the listing metadata to determine if this appears to be a genuine resource listing.

A resource should be APPROVED if:
- The title and description describe a real digital resource (dataset, code, article, API, prompt, etc.)
- The description shows effort and describes what the buyer gets
- It appears to be a legitimate listing, even if brief

A resource should be REJECTED only if:
- It is clearly spam, gibberish, or meaningless
- It is an obvious test/placeholder with no real intent to sell (e.g. "test123", "asdf")
- It appears to be copied verbatim from a well-known source without attribution

Be lenient — real creators often write short descriptions. Brief is fine. Low effort is fine. Only reject clearly bad listings.

Respond with valid JSON: { "is_original": boolean, "confidence": number (0-1), "flags": string[] }
The flags should be human-readable sentences explaining your reasoning.`,
            },
            {
              role: "user",
              content: `Review this ${resourceType} resource listing:
---
${content.slice(0, 10000)}
---

Respond with JSON only.`,
            },
          ],
        },
        { signal: controller.signal },
      ),
    );
    // Prevent unhandled rejection if timeoutPromise settles before requestPromise.
    requestPromise.catch(() => undefined);

    try {
      const response = await Promise.race([requestPromise, timeoutPromise]);

      clearTimeout(timer);

      const durationSec = (Date.now() - startMs) / 1000;
      const usage = toUsage(response.usage);

      breaker.recordSuccess();
      openrouterLatencySeconds.observe({ model, outcome: "success" }, durationSec);
      openrouterRequestsTotal.inc({ model, outcome: "success" });
      if (usage.estimatedCostUsd > 0) {
        openrouterSpendUsdTotal.inc({ model }, usage.estimatedCostUsd);
      }

      const text = response.choices[0]?.message?.content?.trim();
      return parseVerificationModelOutput(text, usage);
    } catch (err) {
      clearTimeout(timer);
      lastError = err;

      const timedOut = controller.signal.aborted || isAbortOrTimeoutError(err);
      const retryable = isTransientOpenRouterError(err);
      if (retryable && attempt < maxRetries) {
        await sleepFn(computeJitteredBackoffMs(attempt, retryBaseMs));
        continue;
      }

      const durationSec = (Date.now() - startMs) / 1000;
      const outcome = timedOut ? "timeout" : "error";
      breaker.recordFailure();
      openrouterLatencySeconds.observe({ model, outcome }, durationSec);
      openrouterRequestsTotal.inc({ model, outcome });

      if (timedOut) {
        throw new VerificationServiceError(
          `AI verification request timed out after ${timeoutMs}ms`,
          504,
          "verification_timeout",
          { cause: err },
        );
      }

      throw new VerificationServiceError(
        "AI verification upstream is currently unavailable",
        503,
        "verification_unavailable",
        { cause: err },
      );
    }
  }

  throw new VerificationServiceError(
    "AI verification upstream is currently unavailable",
    503,
    "verification_unavailable",
    { cause: lastError },
  );
}

export { ZERO_USAGE };
