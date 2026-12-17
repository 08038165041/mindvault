import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { UrlGuardError } from "../lib/urlGuard.js";

const VALID_API_KEY = "mv_webhook_test_key";
const VALID_API_KEY_HASH = createHash("sha256").update(VALID_API_KEY).digest("hex");

const authedPublisher = {
  id: "pub-1",
  name: "Alice",
  email: "alice@example.com",
  walletAddress: "GALICE",
  apiKeyHash: VALID_API_KEY_HASH,
  createdAt: new Date("2026-01-01"),
};

let publisherRows: Array<typeof authedPublisher> = [];

const {
  mockCreateWebhook,
  mockListWebhooks,
  mockDeleteWebhook,
  mockTestWebhook,
  mockListDeliveries,
} = vi.hoisted(() => ({
  mockCreateWebhook: vi.fn(),
  mockListWebhooks: vi.fn(),
  mockDeleteWebhook: vi.fn(),
  mockTestWebhook: vi.fn(),
  mockListDeliveries: vi.fn(),
}));

vi.mock("../db/client.js", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => Promise.resolve(publisherRows),
      }),
    }),
  },
}));

vi.mock("../services/webhookService.js", () => ({
  createPublisherWebhook: mockCreateWebhook,
  listPublisherWebhooks: mockListWebhooks,
  deletePublisherWebhook: mockDeleteWebhook,
  testPublisherWebhook: mockTestWebhook,
  listWebhookDeliveries: mockListDeliveries,
  UrlGuardError,
}));

import webhookRouter from "./webhooks.js";

function createTestApp() {
  const app = express();
  app.use(express.json());
  app.use(webhookRouter);
  return app;
}

describe("/publishers/me/webhooks routes (#360)", () => {
  beforeEach(() => {
    publisherRows = [authedPublisher];
    mockCreateWebhook.mockReset();
    mockListWebhooks.mockReset();
    mockDeleteWebhook.mockReset();
    mockTestWebhook.mockReset();
    mockListDeliveries.mockReset();
  });

  it("returns 401 when x-api-key is missing", async () => {
    const res = await request(createTestApp()).get("/publishers/me/webhooks");
    expect(res.status).toBe(401);
  });

  it("registers a webhook and returns 201 with one-time secret", async () => {
    mockCreateWebhook.mockResolvedValue({
      id: "wh-1",
      publisherId: "pub-1",
      url: "https://hooks.example.com/events",
      secret: "whsec_secret_once",
      secretPreview: "whsec_...once",
      events: ["resource.purchased", "resource.verified"],
      enabled: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });

    const res = await request(createTestApp())
      .post("/publishers/me/webhooks")
      .set("x-api-key", VALID_API_KEY)
      .send({
        url: "https://hooks.example.com/events",
        events: ["resource.purchased", "resource.verified"],
      });

    expect(res.status).toBe(201);
    expect(res.body.secret).toBe("whsec_secret_once");
    expect(mockCreateWebhook).toHaveBeenCalledWith("pub-1", {
      url: "https://hooks.example.com/events",
      events: ["resource.purchased", "resource.verified"],
    });
  });

  it("returns 400 when urlGuard rejects an SSRF webhook URL on registration", async () => {
    mockCreateWebhook.mockRejectedValue(
      new UrlGuardError("PRIVATE_IP_BLOCKED", "Webhook target IP is private"),
    );

    const res = await request(createTestApp())
      .post("/publishers/me/webhooks")
      .set("x-api-key", VALID_API_KEY)
      .send({
        url: "https://169.254.169.254/latest/meta-data/",
        events: ["resource.purchased"],
      });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      error: "Webhook target IP is private",
      code: "PRIVATE_IP_BLOCKED",
    });
  });

  it("lists publisher webhooks", async () => {
    mockListWebhooks.mockResolvedValue([
      {
        id: "wh-1",
        publisherId: "pub-1",
        url: "https://hooks.example.com/events",
        secretPreview: "whsec_...abcd",
        events: ["resource.purchased"],
        enabled: true,
      },
    ]);

    const res = await request(createTestApp())
      .get("/publishers/me/webhooks")
      .set("x-api-key", VALID_API_KEY);

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0].secret).toBeUndefined();
  });

  it("triggers a signed test delivery for an owned webhook", async () => {
    mockTestWebhook.mockResolvedValue({
      deliveryId: "del-1",
      status: "delivered",
      attempts: 1,
      statusCode: 200,
      error: null,
    });

    const res = await request(createTestApp())
      .post("/publishers/me/webhooks/wh-1/test")
      .set("x-api-key", VALID_API_KEY);

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("delivered");
    expect(mockTestWebhook).toHaveBeenCalledWith("pub-1", "wh-1");
  });

  it("returns 404 when testing or deleting an unknown webhook", async () => {
    mockTestWebhook.mockResolvedValue(null);
    mockDeleteWebhook.mockResolvedValue(null);

    const testRes = await request(createTestApp())
      .post("/publishers/me/webhooks/missing/test")
      .set("x-api-key", VALID_API_KEY);
    expect(testRes.status).toBe(404);

    const delRes = await request(createTestApp())
      .delete("/publishers/me/webhooks/missing")
      .set("x-api-key", VALID_API_KEY);
    expect(delRes.status).toBe(404);
  });

  it("deletes an owned webhook", async () => {
    mockDeleteWebhook.mockResolvedValue({ id: "wh-1" });

    const res = await request(createTestApp())
      .delete("/publishers/me/webhooks/wh-1")
      .set("x-api-key", VALID_API_KEY);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ message: "Webhook deleted", id: "wh-1" });
  });
});
