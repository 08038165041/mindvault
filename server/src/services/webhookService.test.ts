import { describe, expect, it, vi } from "vitest";
import {
  WebhookDeliveryEngine,
  type WebhookDeliveryStore,
  type WebhookDeliveryUpdate,
} from "./webhookService.js";
import { UrlGuardError } from "../lib/urlGuard.js";
import {
  verifyWebhookSignature,
  WEBHOOK_DELIVERY_HEADER,
  WEBHOOK_EVENT_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
} from "../lib/webhookSignature.js";

vi.mock("../config.js", () => ({
  config: {
    WEBHOOK_MAX_CONCURRENCY: 5,
    WEBHOOK_TIMEOUT_MS: 5_000,
    WEBHOOK_MAX_ATTEMPTS: 3,
    WEBHOOK_BASE_BACKOFF_MS: 10,
  },
}));

vi.mock("../db/client.js", () => ({
  db: {},
}));

vi.mock("../lib/logger.js", () => ({
  getLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

function createInMemoryStore() {
  const records = new Map<
    string,
    {
      id: string;
      webhookId: string;
      eventType: string;
      status: string;
      attempts: number;
      lastStatusCode?: number | null;
      lastError?: string | null;
      deliveredAt?: Date | null;
      deadLetteredAt?: Date | null;
      history: WebhookDeliveryUpdate[];
    }
  >();

  const store: WebhookDeliveryStore = {
    async createDelivery(input) {
      records.set(input.id, {
        id: input.id,
        webhookId: input.webhookId,
        eventType: input.eventType,
        status: "pending",
        attempts: 0,
        history: [],
      });
    },
    async updateDelivery(id, update) {
      const existing = records.get(id)!;
      existing.status = update.status;
      existing.attempts = update.attempts;
      existing.lastStatusCode = update.lastStatusCode;
      existing.lastError = update.lastError;
      existing.deliveredAt = update.deliveredAt;
      existing.deadLetteredAt = update.deadLetteredAt;
      existing.history.push(update);
    },
  };

  return { store, records };
}

describe("WebhookDeliveryEngine (#360)", () => {
  const secret = "whsec_abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890";
  const allowPublicUrl = async (raw: string) => new URL(raw);

  it("delivers signed webhook payloads with verifiable X-MindVault-Signature headers", async () => {
    const { store, records } = createInMemoryStore();
    const captured: Array<{ body: string; headers: Record<string, string> }> = [];

    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      captured.push({
        body: String(init?.body ?? ""),
        headers: (init?.headers ?? {}) as Record<string, string>,
      });
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;

    const engine = new WebhookDeliveryEngine({
      store,
      fetchImpl: fetchMock,
      assertSafeUrl: allowPublicUrl,
      baseBackoffMs: 5,
    });

    const deliveryId = await engine.enqueueDelivery({
      webhookId: "wh-1",
      publisherId: "pub-1",
      url: "https://hooks.example.com/sales",
      secret,
      eventType: "resource.purchased",
      payload: { resourceId: "res-1", amount: "2.50" },
    });

    await engine.whenIdle();

    expect(captured).toHaveLength(1);
    const { body, headers } = captured[0]!;
    expect(headers[WEBHOOK_EVENT_HEADER]).toBe("resource.purchased");
    expect(headers[WEBHOOK_DELIVERY_HEADER]).toBe(deliveryId);
    expect(verifyWebhookSignature(body, headers[WEBHOOK_SIGNATURE_HEADER]!, secret)).toBe(true);

    const record = records.get(deliveryId)!;
    expect(record.status).toBe("delivered");
    expect(record.attempts).toBe(1);
    expect(record.lastStatusCode).toBe(200);
    expect(record.deliveredAt).toBeInstanceOf(Date);
  });

  it("retries automatically on 5xx responses and succeeds when upstream recovers", async () => {
    const { store, records } = createInMemoryStore();
    let calls = 0;

    const fetchMock = vi.fn(async () => {
      calls += 1;
      if (calls < 3) {
        return new Response("upstream error", { status: 503 });
      }
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;

    const engine = new WebhookDeliveryEngine({
      store,
      fetchImpl: fetchMock,
      assertSafeUrl: allowPublicUrl,
      maxAttempts: 4,
      baseBackoffMs: 5,
      maxBackoffMs: 20,
    });

    const deliveryId = await engine.enqueueDelivery({
      webhookId: "wh-1",
      publisherId: "pub-1",
      url: "https://hooks.example.com/retry",
      secret,
      eventType: "resource.verified",
      payload: { resourceId: "res-2", isOriginal: true },
    });

    await engine.whenIdle();

    expect(calls).toBe(3);
    const record = records.get(deliveryId)!;
    expect(record.status).toBe("delivered");
    expect(record.attempts).toBe(3);
    expect(record.history.map((h) => h.status)).toEqual(["retrying", "retrying", "delivered"]);
  });

  it("moves delivery to dead_letter when retries are exhausted on 5xx/timeouts", async () => {
    const { store, records } = createInMemoryStore();
    const fetchMock = vi.fn(async () => {
      throw new Error("Webhook delivery timeout");
    }) as unknown as typeof fetch;

    const engine = new WebhookDeliveryEngine({
      store,
      fetchImpl: fetchMock,
      assertSafeUrl: allowPublicUrl,
      maxAttempts: 3,
      baseBackoffMs: 5,
      maxBackoffMs: 20,
    });

    const deliveryId = await engine.enqueueDelivery({
      webhookId: "wh-1",
      publisherId: "pub-1",
      url: "https://hooks.example.com/slow",
      secret,
      eventType: "resource.flagged",
      payload: { resourceId: "res-3", isOriginal: false },
    });

    await engine.whenIdle();

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const record = records.get(deliveryId)!;
    expect(record.status).toBe("dead_letter");
    expect(record.attempts).toBe(3);
    expect(record.deadLetteredAt).toBeInstanceOf(Date);
    expect(record.lastError).toContain("timeout");
  });

  it("dead-letters immediately when SSRF guard blocks delivery (e.g. DNS rebinding)", async () => {
    const { store, records } = createInMemoryStore();
    const fetchMock = vi.fn() as unknown as typeof fetch;

    const engine = new WebhookDeliveryEngine({
      store,
      fetchImpl: fetchMock,
      assertSafeUrl: async () => {
        throw new UrlGuardError("PRIVATE_IP_BLOCKED", "Resolved to 127.0.0.1");
      },
      maxAttempts: 3,
      baseBackoffMs: 5,
    });

    const deliveryId = await engine.enqueueDelivery({
      webhookId: "wh-rebind",
      publisherId: "pub-1",
      url: "https://rebind.example.com/hook",
      secret,
      eventType: "resource.purchased",
      payload: { resourceId: "res-4" },
    });

    await engine.whenIdle();

    expect(fetchMock).not.toHaveBeenCalled();
    const record = records.get(deliveryId)!;
    expect(record.status).toBe("dead_letter");
    expect(record.attempts).toBe(1);
    expect(record.lastError).toContain("SSRF blocked");
  });

  it("enforces bounded concurrency across parallel webhook deliveries", async () => {
    const { store } = createInMemoryStore();
    let current = 0;
    let maxSeen = 0;

    const fetchMock = vi.fn(async () => {
      current += 1;
      maxSeen = Math.max(maxSeen, current);
      await new Promise((r) => setTimeout(r, 15));
      current -= 1;
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;

    const engine = new WebhookDeliveryEngine({
      store,
      fetchImpl: fetchMock,
      assertSafeUrl: allowPublicUrl,
      maxConcurrency: 2,
      baseBackoffMs: 5,
    });

    await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        engine.enqueueDelivery({
          webhookId: `wh-${i}`,
          publisherId: "pub-1",
          url: "https://hooks.example.com/cb",
          secret,
          eventType: "resource.purchased",
          payload: { index: i },
        }),
      ),
    );

    await engine.whenIdle();

    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(maxSeen).toBeLessThanOrEqual(2);
  });
});
