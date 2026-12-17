import { Router, type Router as RouterType } from "express";
import { apiKeyAuth } from "../middleware/apiKeyAuth.js";
import { validate } from "../middleware/validate.js";
import { createWebhookSchema } from "../schemas/requests.js";
import {
  createPublisherWebhook,
  deletePublisherWebhook,
  listPublisherWebhooks,
  listWebhookDeliveries,
  testPublisherWebhook,
  UrlGuardError,
} from "../services/webhookService.js";

const router: RouterType = Router();

// POST /publishers/me/webhooks — register a webhook (authenticated)
router.post(
  "/publishers/me/webhooks",
  apiKeyAuth,
  validate(createWebhookSchema),
  async (req, res) => {
    try {
      const created = await createPublisherWebhook(req.publisher!.id, req.body);
      res.status(201).json(created);
    } catch (err) {
      if (err instanceof UrlGuardError) {
        res.status(400).json({ error: err.message, code: err.code });
        return;
      }
      throw err;
    }
  },
);

// GET /publishers/me/webhooks — list own webhooks (authenticated)
router.get("/publishers/me/webhooks", apiKeyAuth, async (req, res) => {
  const webhooks = await listPublisherWebhooks(req.publisher!.id);
  res.json(webhooks);
});

// POST /publishers/me/webhooks/:id/test — send a signed test event (authenticated)
router.post("/publishers/me/webhooks/:id/test", apiKeyAuth, async (req, res) => {
  const webhookId = req.params.id as string;
  const result = await testPublisherWebhook(req.publisher!.id, webhookId);
  if (!result) {
    res.status(404).json({ error: "Webhook not found" });
    return;
  }
  res.json(result);
});

// GET /publishers/me/webhooks/:id/deliveries — inspect recent deliveries (authenticated)
router.get("/publishers/me/webhooks/:id/deliveries", apiKeyAuth, async (req, res) => {
  const webhookId = req.params.id as string;
  const limitRaw = req.query["limit"];
  const limit = typeof limitRaw === "string" && /^\d+$/.test(limitRaw) ? Number(limitRaw) : 25;
  const deliveries = await listWebhookDeliveries(req.publisher!.id, webhookId, limit);
  if (!deliveries) {
    res.status(404).json({ error: "Webhook not found" });
    return;
  }
  res.json(deliveries);
});

// DELETE /publishers/me/webhooks/:id — delete a webhook (authenticated)
router.delete("/publishers/me/webhooks/:id", apiKeyAuth, async (req, res) => {
  const webhookId = req.params.id as string;
  const deleted = await deletePublisherWebhook(req.publisher!.id, webhookId);
  if (!deleted) {
    res.status(404).json({ error: "Webhook not found" });
    return;
  }
  res.json({ message: "Webhook deleted", id: deleted.id });
});

export default router;
