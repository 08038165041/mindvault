import { timingSafeEqual } from "node:crypto";
import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import { z } from "zod/v4";
import { config } from "../config.js";
import {
  getLastReconciliationReport,
  reconcileReceipts,
} from "../services/reconciliationService.js";

const adminRouter: IRouter = Router();

const reconciliationQuerySchema = z
  .object({
    windowHours: z.coerce.number().positive().max(24 * 30).optional(),
    since: z.iso.datetime().optional(),
    until: z.iso.datetime().optional(),
    pageSize: z.coerce.number().int().min(1).max(200).optional(),
    maxPayments: z.coerce.number().int().min(1).max(2000).optional(),
    offset: z.coerce.number().int().min(0).optional(),
    rpcConcurrency: z.coerce.number().int().min(1).max(20).optional(),
    cached: z.enum(["true", "false"]).optional(),
  })
  .strict();

function tokensMatch(expected: string, provided: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(provided, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function adminAuth(req: Request, res: Response, next: NextFunction): void {
  const expected = config.ADMIN_TOKEN;
  if (!expected) {
    res.status(404).json({ error: "Admin endpoints are disabled" });
    return;
  }

  const authHeader = req.headers.authorization;
  const bearer = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : undefined;
  const headerToken =
    typeof req.headers["x-admin-token"] === "string"
      ? req.headers["x-admin-token"].trim()
      : undefined;
  const provided = bearer || headerToken;

  if (!provided || !tokensMatch(expected, provided)) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  next();
}

// GET /admin/reconciliation/report — authenticated on-chain receipt reconciliation audit (#365)
adminRouter.get("/admin/reconciliation/report", adminAuth, async (req: Request, res: Response) => {
  const parsed = reconciliationQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({
      error: "Invalid query parameters",
      issues: parsed.error.issues,
    });
    return;
  }

  const { windowHours, since, until, pageSize, maxPayments, offset, rpcConcurrency, cached } =
    parsed.data;

  if (cached === "true") {
    const last = getLastReconciliationReport();
    if (last) {
      res.json({ cached: true, ...last });
      return;
    }
  }

  const windowStart = since ? new Date(since) : undefined;
  const windowEnd = until ? new Date(until) : undefined;

  if (windowStart && windowEnd && windowStart > windowEnd) {
    res.status(400).json({ error: "'since' must be earlier than or equal to 'until'" });
    return;
  }

  const report = await reconcileReceipts({
    windowStart,
    windowEnd,
    windowHours: windowHours ?? config.RECONCILIATION_WINDOW_HOURS,
    pageSize,
    maxPayments,
    offset,
    rpcConcurrency: rpcConcurrency ?? config.RECONCILIATION_RPC_CONCURRENCY,
  });

  res.json(report);
});

export default adminRouter;
