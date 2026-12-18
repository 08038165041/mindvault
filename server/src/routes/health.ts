import { Router, type Request, type Response, type Router as RouterType } from "express";
import { probeDatabase, probeSchema, probeSorobanRpc } from "../lib/probes.js";
import { evaluateReadiness } from "../lib/readiness.js";
import { isAccepting } from "../lib/lifecycle.js";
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
  // During graceful shutdown, fail readiness immediately so load balancers stop
  // routing new traffic while in-flight requests drain.
  if (!isAccepting()) {
    res.status(503).json({
      status: "shutting_down",
      service: "mindvault",
      timestamp: new Date().toISOString(),
    });
    return;
  }

  const [database, schema, sorobanRpc] = await Promise.all([
    probeDatabase(),
    probeSchema(),
    probeSorobanRpc(),
  ]);

  const checks = { database, schema, sorobanRpc };
  const evaluation = evaluateReadiness(checks);
  const httpStatus = evaluation.status === "ok" ? 200 : 503;

  res.status(httpStatus).json({
    status: evaluation.status,
    ...(evaluation.reason ? { reason: evaluation.reason } : {}),
    service: "mindvault",
    checks,
    timestamp: new Date().toISOString(),
  });
}

router.get("/ready", handleReadiness);
router.get("/health/ready", handleReadiness);
  const { httpStatus, body } = await evaluateReadiness(async () => {
    const [database, sorobanRpc] = await Promise.all([probeDatabase(), probeSorobanRpc()]);
    return { database, sorobanRpc };
  });

  res.status(httpStatus).json(body);
}

router.get("/health/ready", handleReadiness);
router.get("/ready", handleReadiness);

export default router;
