import { Router, type Request, type Response, type Router as RouterType } from "express";
import { probeDatabase, probeSorobanRpc } from "../lib/probes.js";
import { evaluateReadiness } from "../lib/readiness.js";

const router: RouterType = Router();

router.get("/health", (_req, res) => {
  res.json({
    status: "ok",
    service: "mindvault",
    timestamp: new Date().toISOString(),
  });
});

async function handleReadiness(_req: Request, res: Response): Promise<void> {
  const { httpStatus, body } = await evaluateReadiness(async () => {
    const [database, sorobanRpc] = await Promise.all([probeDatabase(), probeSorobanRpc()]);
    return { database, sorobanRpc };
  });

  res.status(httpStatus).json(body);
}

router.get("/health/ready", handleReadiness);
router.get("/ready", handleReadiness);

export default router;
