import { Router, type Router as RouterType } from "express";
import { apiKeyAuth } from "../middleware/apiKeyAuth.js";
import { validate } from "../middleware/validate.js";
import { publisherRegisterSchema } from "../schemas/requests.js";
import { registerPublisher, getPublisherResources } from "../services/publisherService.js";
import {
  getPublisherAnalytics,
  getPublisherLeaderboard,
} from "../services/publisherAnalyticsService.js";
import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { publishers } from "../db/schema.js";

const router: RouterType = Router();

// POST /publishers — register a new publisher (public)
router.post("/publishers", validate(publisherRegisterSchema), async (req, res) => {
  try {
    const { publisher, apiKey } = await registerPublisher(req.body);
    res.status(201).json({
      id: publisher.id,
      name: publisher.name,
      email: publisher.email,
      walletAddress: publisher.walletAddress,
      apiKey, // shown once — store it securely
      createdAt: publisher.createdAt,
    });
  } catch (err: any) {
    if (err.message?.includes("unique")) {
      res.status(409).json({ error: "Email already registered" });
      return;
    }
    throw err;
  }
});

// GET /publishers/wallet/:address — look up publisher by wallet (public)
router.get("/publishers/wallet/:address", async (req, res) => {
  const address = req.params.address as string;
  const publisher = await db
    .select({
      id: publishers.id,
      name: publishers.name,
      email: publishers.email,
      walletAddress: publishers.walletAddress,
      createdAt: publishers.createdAt,
    })
    .from(publishers)
    .where(eq(publishers.walletAddress, address))
    .then((rows) => rows[0] ?? null);

  if (!publisher) {
    res.status(404).json({ error: "No publisher found for this wallet" });
    return;
  }

  res.json(publisher);
});

// GET /publishers/me — own profile (authenticated)
router.get("/publishers/me", apiKeyAuth, async (req, res) => {
  const pub = req.publisher!;
  res.json({
    id: pub.id,
    name: pub.name,
    email: pub.email,
    walletAddress: pub.walletAddress,
    createdAt: pub.createdAt,
  });
});

// GET /publishers/me/resources — own resources (authenticated)
router.get("/publishers/me/resources", apiKeyAuth, async (req, res) => {
  const resources = await getPublisherResources(req.publisher!.id);
  res.json(resources);
});

// GET /publishers/me/analytics — earnings and stats (authenticated)
router.get("/publishers/me/analytics", apiKeyAuth, async (req, res) => {
  const analytics = await getPublisherAnalytics({
    id: req.publisher!.id,
    walletAddress: req.publisher!.walletAddress,
  });

  res.json(analytics);
});

// GET /publishers/leaderboard — public creator leaderboard
router.get("/publishers/leaderboard", async (_req, res) => {
  const leaderboard = await getPublisherLeaderboard();
  res.json(leaderboard);
});

export default router;
