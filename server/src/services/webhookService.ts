import { and, desc, eq } from "drizzle-orm";
import { createId } from "@paralleldrive/cuid2";
import { db } from "../db/client.js";
import * as schema from "../db/schema.js";
import type { WebhookEventType, WebhookSubscribableEvent } from "../db/schema.js";
import { config } from "../config.js";
import { getLogger } from "../lib/logger.js";
import { assertSafeWebhookUrl, UrlGuardError, type AssertSafeUrlOptions } from "../lib/urlGuard.js";
import {
  generateWebhookSecret,
  maskWebhookSecret,
  signWebhookPayload,
  WEBHOOK_DELIVERY_HEADER,
  WEBHOOK_EVENT_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
} from "../lib/webhookSignature.js";

export type WebhookRow = typeof schema.publisherWebhooks.$inferSelect;
export type WebhookDeliveryRow = typeof schema.webhookDeliveries.$inferSelect;

export interface PublicWebhookView {
  id: string;
  publisherId: string;
  url: string;
  secretPreview: string;
  events: WebhookSubscribableEvent[];
  enabled: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreatedWebhookView extends PublicWebhookView {
  /** Plaintext signing secret shown once upon creation. */
  secret: string;
}

export interface WebhookDeliveryJob {
  deliveryId: string;
  webhookId: string;
  publisherId: string;
  url: string;
  secret: string;
  eventType: WebhookEventType;
  payload: Record<string, unknown>;
  attempt: number;
  maxAttempts: number;
}

export interface WebhookDeliveryUpdate {
  status: "pending" | "delivered" | "retrying" | "dead_letter";
  attempts: number;
  lastStatusCode?: number | null;
  lastError?: string | null;
  nextAttemptAt?: Date | null;
  deliveredAt?: Date | null;
  deadLetteredAt?: Date | null;
}

export interface WebhookDeliveryStore {
  createDelivery(input: {
    id: string;
    webhookId: string;
    publisherId: string;
    eventType: WebhookEventType;
    payload: Record<string, unknown>;
    maxAttempts: number;
  }): Promise<void>;
  updateDelivery(id: string, update: WebhookDeliveryUpdate): Promise<void>;
}

const drizzleDeliveryStore: WebhookDeliveryStore = {
  async createDelivery(input) {
    await db.insert(schema.webhookDeliveries).values({
      id: input.id,
      webhookId: input.webhookId,
      publisherId: input.publisherId,
      eventType: input.eventType,
      payload: input.payload,
      status: "pending",
      attempts: 0,
      maxAttempts: input.maxAttempts,
    });
  },
  async updateDelivery(id, update) {
    await db
      .update(schema.webhookDeliveries)
      .set({
        status: update.status,
        attempts: update.attempts,
        lastStatusCode: update.lastStatusCode ?? null,
        lastError: update.lastError ?? null,
        nextAttemptAt: update.nextAttemptAt ?? null,
        deliveredAt: update.deliveredAt ?? null,
        deadLetteredAt: update.deadLetteredAt ?? null,
        updatedAt: new Date(),
      })
      .where(eq(schema.webhookDeliveries.id, id));
  },
};

export interface WebhookAttemptResult {
  deliveryId: string;
  status: "delivered" | "retrying" | "dead_letter";
  attempts: number;
  statusCode: number | null;
  error: string | null;
}

export interface WebhookDeliveryEngineOptions {
  maxConcurrency?: number;
  timeoutMs?: number;
  maxAttempts?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  store?: WebhookDeliveryStore;
  fetchImpl?: typeof fetch;
  assertSafeUrl?: (rawUrl: string) => Promise<URL>;
  urlGuardOptions?: AssertSafeUrlOptions;
}

function isRetryableHttpStatus(status: number): boolean {
  return status >= 500 || status === 408 || status === 429;
}

/**
 * Compute bounded exponential backoff delay (attempt is 1-based).
 */
export function computeBackoffDelayMs(
  attempt: number,
  baseBackoffMs: number,
  maxBackoffMs: number,
): number {
  const exponent = Math.max(0, attempt - 1);
  return Math.min(maxBackoffMs, baseBackoffMs * 2 ** exponent);
}

/**
 * Asynchronous webhook delivery engine with:
 * - Bounded concurrency queue
 * - Per-attempt SSRF validation (`urlGuard`) and redirect blocking
 * - HMAC-SHA256 + timestamp signing (`X-MindVault-Signature`)
 * - Exponential backoff retries for 5xx / 408 / 429 / network errors / timeouts
 * - Dead-letter tracking upon retry exhaustion or permanent failure
 * - Graceful shutdown draining
 */
export class WebhookDeliveryEngine {
  private readonly maxConcurrency: number;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly store: WebhookDeliveryStore;
  private readonly fetchImpl: typeof fetch;
  private readonly assertSafeUrl: (rawUrl: string) => Promise<URL>;

  private readonly queue: WebhookDeliveryJob[] = [];
  private readonly activeTasks = new Set<Promise<void>>();
  private readonly retryTimers = new Set<ReturnType<typeof setTimeout>>();
  private idleResolvers: Array<() => void> = [];
  private stopped = false;

  constructor(options: WebhookDeliveryEngineOptions = {}) {
    this.maxConcurrency = Math.max(
      1,
      options.maxConcurrency ?? config.WEBHOOK_MAX_CONCURRENCY ?? 5,
    );
    this.timeoutMs = Math.max(100, options.timeoutMs ?? config.WEBHOOK_TIMEOUT_MS ?? 10_000);
    this.maxAttempts = Math.max(1, options.maxAttempts ?? config.WEBHOOK_MAX_ATTEMPTS ?? 5);
    this.baseBackoffMs = Math.max(
      1,
      options.baseBackoffMs ?? config.WEBHOOK_BASE_BACKOFF_MS ?? 1_000,
    );
    this.maxBackoffMs = Math.max(this.baseBackoffMs, options.maxBackoffMs ?? 60_000);
    this.store = options.store ?? drizzleDeliveryStore;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.assertSafeUrl =
      options.assertSafeUrl ??
      ((url: string) => assertSafeWebhookUrl(url, options.urlGuardOptions));
  }

  get inFlightCount(): number {
    return this.activeTasks.size;
  }

  get queuedCount(): number {
    return this.queue.length;
  }

  get scheduledRetryCount(): number {
    return this.retryTimers.size;
  }

  /**
   * Persist a new delivery record and enqueue it for asynchronous delivery.
   */
  async enqueueDelivery(params: {
    webhookId: string;
    publisherId: string;
    url: string;
    secret: string;
    eventType: WebhookEventType;
    payload: Record<string, unknown>;
    maxAttempts?: number;
  }): Promise<string> {
    if (this.stopped) {
      throw new Error("Webhook delivery engine is stopped");
    }

    const deliveryId = createId();
    const maxAttempts = params.maxAttempts ?? this.maxAttempts;

    await this.store.createDelivery({
      id: deliveryId,
      webhookId: params.webhookId,
      publisherId: params.publisherId,
      eventType: params.eventType,
      payload: params.payload,
      maxAttempts,
    });

    this.enqueueJob({
      deliveryId,
      webhookId: params.webhookId,
      publisherId: params.publisherId,
      url: params.url,
      secret: params.secret,
      eventType: params.eventType,
      payload: params.payload,
      attempt: 0,
      maxAttempts,
    });

    return deliveryId;
  }

  /**
   * Persist a delivery record and execute its first attempt immediately, returning
   * the result (used by POST /publishers/me/webhooks/:id/test). If the first attempt
   * fails with a retryable error, retries are still scheduled asynchronously unless
   * `maxAttempts === 1`.
   */
  async deliverImmediate(params: {
    webhookId: string;
    publisherId: string;
    url: string;
    secret: string;
    eventType: WebhookEventType;
    payload: Record<string, unknown>;
    maxAttempts?: number;
  }): Promise<WebhookAttemptResult> {
    const deliveryId = createId();
    const maxAttempts = params.maxAttempts ?? 1;

    await this.store.createDelivery({
      id: deliveryId,
      webhookId: params.webhookId,
      publisherId: params.publisherId,
      eventType: params.eventType,
      payload: params.payload,
      maxAttempts,
    });

    return this.executeAttempt({
      deliveryId,
      webhookId: params.webhookId,
      publisherId: params.publisherId,
      url: params.url,
      secret: params.secret,
      eventType: params.eventType,
      payload: params.payload,
      attempt: 0,
      maxAttempts,
    });
  }

  private enqueueJob(job: WebhookDeliveryJob): void {
    if (this.stopped) return;
    this.queue.push(job);
    this.pump();
  }

  private pump(): void {
    while (!this.stopped && this.activeTasks.size < this.maxConcurrency && this.queue.length > 0) {
      const job = this.queue.shift()!;
      const task = this.executeAttempt(job)
        .then(() => undefined)
        .catch((err) => {
          getLogger().error(
            { event: "webhook_delivery_unhandled_error", deliveryId: job.deliveryId, err },
            "unexpected error in webhook delivery worker",
          );
        })
        .finally(() => {
          this.activeTasks.delete(task);
          this.pump();
          this.checkIdle();
        });
      this.activeTasks.add(task);
    }
    this.checkIdle();
  }

  private checkIdle(): void {
    if (
      this.queue.length === 0 &&
      this.activeTasks.size === 0 &&
      this.retryTimers.size === 0 &&
      this.idleResolvers.length > 0
    ) {
      const resolvers = this.idleResolvers;
      this.idleResolvers = [];
      for (const resolve of resolvers) resolve();
    }
  }

  /**
   * Resolves once all queued jobs, active HTTP requests, and scheduled retries have finished.
   */
  whenIdle(): Promise<void> {
    if (this.queue.length === 0 && this.activeTasks.size === 0 && this.retryTimers.size === 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.idleResolvers.push(resolve);
    });
  }

  /**
   * Stop scheduling new deliveries or retries and await any in-flight HTTP deliveries.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    this.queue.length = 0;
    for (const timer of this.retryTimers) {
      clearTimeout(timer);
    }
    this.retryTimers.clear();
    if (this.activeTasks.size > 0) {
      await Promise.allSettled(Array.from(this.activeTasks));
    }
    this.checkIdle();
  }

  private async executeAttempt(job: WebhookDeliveryJob): Promise<WebhookAttemptResult> {
    const attempt = job.attempt + 1;
    const log = getLogger();

    // Re-enforce SSRF checks right before delivery to guard against DNS rebinding.
    try {
      await this.assertSafeUrl(job.url);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await this.store.updateDelivery(job.deliveryId, {
        status: "dead_letter",
        attempts: attempt,
        lastStatusCode: null,
        lastError: `SSRF blocked: ${message}`,
        deadLetteredAt: new Date(),
      });
      log.warn(
        {
          event: "webhook_delivery_ssrf_blocked",
          deliveryId: job.deliveryId,
          webhookId: job.webhookId,
          error: message,
        },
        "webhook delivery blocked by URL guard",
      );
      return {
        deliveryId: job.deliveryId,
        status: "dead_letter",
        attempts: attempt,
        statusCode: null,
        error: `SSRF blocked: ${message}`,
      };
    }

    const envelope = {
      id: job.deliveryId,
      event: job.eventType,
      createdAt: new Date().toISOString(),
      data: job.payload,
    };
    const rawBody = JSON.stringify(envelope);
    const { header: signatureHeader, timestamp } = signWebhookPayload(rawBody, job.secret);

    let statusCode: number | null = null;
    let errorMessage: string | null = null;
    let retryable = false;

    const controller = new AbortController();
    const timeoutHandle = setTimeout(
      () => controller.abort(new Error("Webhook delivery timeout")),
      this.timeoutMs,
    );
    timeoutHandle.unref?.();

    try {
      const response = await this.fetchImpl(job.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "MindVault-Webhooks/1.0",
          [WEBHOOK_SIGNATURE_HEADER]: signatureHeader,
          [WEBHOOK_EVENT_HEADER]: job.eventType,
          [WEBHOOK_DELIVERY_HEADER]: job.deliveryId,
          [WEBHOOK_TIMESTAMP_HEADER]: String(timestamp),
        },
        body: rawBody,
        redirect: "error",
        signal: controller.signal,
      });

      statusCode = response.status;
      if (response.status >= 200 && response.status < 300) {
        await this.store.updateDelivery(job.deliveryId, {
          status: "delivered",
          attempts: attempt,
          lastStatusCode: statusCode,
          lastError: null,
          nextAttemptAt: null,
          deliveredAt: new Date(),
        });
        log.info(
          {
            event: "webhook_delivered",
            deliveryId: job.deliveryId,
            webhookId: job.webhookId,
            eventType: job.eventType,
            statusCode,
            attempts: attempt,
          },
          "webhook delivered",
        );
        return {
          deliveryId: job.deliveryId,
          status: "delivered",
          attempts: attempt,
          statusCode,
          error: null,
        };
      }

      errorMessage = `HTTP ${response.status}`;
      retryable = isRetryableHttpStatus(response.status);
    } catch (err) {
      errorMessage =
        err instanceof Error ? err.message : typeof err === "string" ? err : "Delivery failed";
      retryable = true;
    } finally {
      clearTimeout(timeoutHandle);
    }

    if (retryable && attempt < job.maxAttempts && !this.stopped) {
      const delayMs = computeBackoffDelayMs(attempt, this.baseBackoffMs, this.maxBackoffMs);
      const nextAttemptAt = new Date(Date.now() + delayMs);

      await this.store.updateDelivery(job.deliveryId, {
        status: "retrying",
        attempts: attempt,
        lastStatusCode: statusCode,
        lastError: errorMessage,
        nextAttemptAt,
      });

      log.warn(
        {
          event: "webhook_delivery_retry_scheduled",
          deliveryId: job.deliveryId,
          webhookId: job.webhookId,
          eventType: job.eventType,
          attempt,
          maxAttempts: job.maxAttempts,
          delayMs,
          statusCode,
          error: errorMessage,
        },
        "webhook delivery failed; scheduling retry",
      );

      const timer = setTimeout(() => {
        this.retryTimers.delete(timer);
        if (!this.stopped) {
          this.enqueueJob({ ...job, attempt });
        } else {
          this.checkIdle();
        }
      }, delayMs);
      timer.unref?.();
      this.retryTimers.add(timer);

      return {
        deliveryId: job.deliveryId,
        status: "retrying",
        attempts: attempt,
        statusCode,
        error: errorMessage,
      };
    }

    await this.store.updateDelivery(job.deliveryId, {
      status: "dead_letter",
      attempts: attempt,
      lastStatusCode: statusCode,
      lastError: errorMessage,
      nextAttemptAt: null,
      deadLetteredAt: new Date(),
    });

    log.error(
      {
        event: "webhook_delivery_dead_letter",
        deliveryId: job.deliveryId,
        webhookId: job.webhookId,
        eventType: job.eventType,
        attempts: attempt,
        maxAttempts: job.maxAttempts,
        statusCode,
        error: errorMessage,
      },
      "webhook delivery exhausted retries and moved to dead-letter",
    );

    return {
      deliveryId: job.deliveryId,
      status: "dead_letter",
      attempts: attempt,
      statusCode,
      error: errorMessage,
    };
  }
}

let defaultEngine: WebhookDeliveryEngine | null = null;

export function getWebhookEngine(): WebhookDeliveryEngine {
  if (!defaultEngine) {
    defaultEngine = new WebhookDeliveryEngine();
  }
  return defaultEngine;
}

export async function stopWebhookEngine(): Promise<void> {
  if (!defaultEngine) return;
  const engine = defaultEngine;
  defaultEngine = null;
  await engine.stop();
}

function toPublicWebhookView(row: WebhookRow): PublicWebhookView {
  return {
    id: row.id,
    publisherId: row.publisherId,
    url: row.url,
    secretPreview: maskWebhookSecret(row.secret),
    events: row.events,
    enabled: row.enabled,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function createPublisherWebhook(
  publisherId: string,
  input: {
    url: string;
    events: WebhookSubscribableEvent[];
    enabled?: boolean;
  },
  urlGuardOptions?: AssertSafeUrlOptions,
): Promise<CreatedWebhookView> {
  await assertSafeWebhookUrl(input.url, urlGuardOptions);

  const secret = generateWebhookSecret();
  const uniqueEvents = Array.from(new Set(input.events));

  const [created] = await db
    .insert(schema.publisherWebhooks)
    .values({
      publisherId,
      url: input.url,
      secret,
      events: uniqueEvents,
      enabled: input.enabled ?? true,
    })
    .returning();

  return {
    ...toPublicWebhookView(created),
    secret,
  };
}

export async function listPublisherWebhooks(publisherId: string): Promise<PublicWebhookView[]> {
  const rows = await db
    .select()
    .from(schema.publisherWebhooks)
    .where(eq(schema.publisherWebhooks.publisherId, publisherId))
    .orderBy(desc(schema.publisherWebhooks.createdAt));

  return rows.map(toPublicWebhookView);
}

export async function deletePublisherWebhook(
  publisherId: string,
  webhookId: string,
): Promise<PublicWebhookView | null> {
  const [deleted] = await db
    .delete(schema.publisherWebhooks)
    .where(
      and(
        eq(schema.publisherWebhooks.id, webhookId),
        eq(schema.publisherWebhooks.publisherId, publisherId),
      ),
    )
    .returning();

  return deleted ? toPublicWebhookView(deleted) : null;
}

export async function listWebhookDeliveries(
  publisherId: string,
  webhookId: string,
  limit = 25,
): Promise<WebhookDeliveryRow[] | null> {
  const webhook = await db
    .select({ id: schema.publisherWebhooks.id })
    .from(schema.publisherWebhooks)
    .where(
      and(
        eq(schema.publisherWebhooks.id, webhookId),
        eq(schema.publisherWebhooks.publisherId, publisherId),
      ),
    )
    .then((rows) => rows[0] ?? null);

  if (!webhook) return null;

  return db
    .select()
    .from(schema.webhookDeliveries)
    .where(eq(schema.webhookDeliveries.webhookId, webhookId))
    .orderBy(desc(schema.webhookDeliveries.createdAt))
    .limit(Math.min(100, Math.max(1, limit)));
}

export async function testPublisherWebhook(
  publisherId: string,
  webhookId: string,
  engine: WebhookDeliveryEngine = getWebhookEngine(),
): Promise<WebhookAttemptResult | null> {
  const webhook = await db
    .select()
    .from(schema.publisherWebhooks)
    .where(
      and(
        eq(schema.publisherWebhooks.id, webhookId),
        eq(schema.publisherWebhooks.publisherId, publisherId),
      ),
    )
    .then((rows) => rows[0] ?? null);

  if (!webhook) return null;

  return engine.deliverImmediate({
    webhookId: webhook.id,
    publisherId: webhook.publisherId,
    url: webhook.url,
    secret: webhook.secret,
    eventType: "webhook.test",
    payload: {
      webhookId: webhook.id,
      message: "MindVault test webhook delivery",
      timestamp: new Date().toISOString(),
    },
    maxAttempts: 1,
  });
}

/**
 * Fan out a publisher event to all enabled webhooks subscribed to `eventType`.
 */
export async function dispatchPublisherEvent(
  publisherId: string,
  eventType: WebhookSubscribableEvent,
  payload: Record<string, unknown>,
  engine: WebhookDeliveryEngine = getWebhookEngine(),
): Promise<string[]> {
  if (!schema.publisherWebhooks) return [];

  const hooks = await db
    .select()
    .from(schema.publisherWebhooks)
    .where(
      and(
        eq(schema.publisherWebhooks.publisherId, publisherId),
        eq(schema.publisherWebhooks.enabled, true),
      ),
    );

  const matching = hooks.filter(
    (hook) => Array.isArray(hook.events) && hook.events.includes(eventType),
  );

  const deliveryIds: string[] = [];
  for (const hook of matching) {
    try {
      const deliveryId = await engine.enqueueDelivery({
        webhookId: hook.id,
        publisherId: hook.publisherId,
        url: hook.url,
        secret: hook.secret,
        eventType,
        payload,
      });
      deliveryIds.push(deliveryId);
    } catch (err) {
      getLogger().error(
        { event: "webhook_enqueue_error", webhookId: hook.id, eventType, err },
        "failed to enqueue webhook delivery",
      );
    }
  }

  return deliveryIds;
}

export async function dispatchResourcePurchasedEvent(params: {
  publisherId: string;
  resourceId: string;
  resourceTitle?: string;
  paymentId: string;
  payerAddress: string;
  recipientAddress: string;
  amount: string;
  paidAt: Date | string;
}): Promise<string[]> {
  return dispatchPublisherEvent(params.publisherId, "resource.purchased", {
    resourceId: params.resourceId,
    resourceTitle: params.resourceTitle,
    paymentId: params.paymentId,
    payerAddress: params.payerAddress,
    recipientAddress: params.recipientAddress,
    amount: params.amount,
    currency: "USDC",
    paidAt: params.paidAt instanceof Date ? params.paidAt.toISOString() : params.paidAt,
  });
}

export async function dispatchVerificationCompletedEvent(params: {
  publisherId: string;
  resourceId: string;
  resourceTitle?: string;
  verificationId: string;
  isOriginal: boolean;
  confidence: number;
  flags: string[];
}): Promise<string[]> {
  const eventType: WebhookSubscribableEvent = params.isOriginal
    ? "resource.verified"
    : "resource.flagged";

  return dispatchPublisherEvent(params.publisherId, eventType, {
    resourceId: params.resourceId,
    resourceTitle: params.resourceTitle,
    verificationId: params.verificationId,
    status: params.isOriginal ? "verified" : "rejected",
    isOriginal: params.isOriginal,
    confidence: params.confidence,
    flags: params.flags,
  });
}

export { UrlGuardError };
