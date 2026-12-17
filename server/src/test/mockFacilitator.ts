import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export type FacilitatorScenario =
  | "valid"
  | "insufficient_funds"
  | "expired_authorization"
  | "facilitator_500"
  | "timeout";

export interface RecordedFacilitatorRequest {
  endpoint: "supported" | "verify" | "settle";
  method: string;
  body?: Record<string, unknown>;
  timestamp: number;
}

export interface MockFacilitatorOptions {
  /** Supported x402 network identifiers (default: `["stellar:testnet"]`). */
  networks?: string[];
  /** Default delay (ms) used when scenario is `"timeout"` (default: `600`). */
  timeoutDelayMs?: number;
  /** Default scenario for `/verify` (default: `"valid"`). */
  verifyScenario?: FacilitatorScenario;
  /** Default scenario for `/settle` (default: `"valid"`). */
  settleScenario?: FacilitatorScenario;
}

export interface MockFacilitatorServer {
  readonly url: string;
  readonly port: number;
  setScenario: (scenario: FacilitatorScenario) => void;
  setSettleScenario: (scenario: FacilitatorScenario) => void;
  enqueueVerifyScenario: (scenario: FacilitatorScenario) => void;
  enqueueSettleScenario: (scenario: FacilitatorScenario) => void;
  setTimeoutDelayMs: (ms: number) => void;
  setPayerBalance: (payer: string, stroops: bigint) => void;
  getRequests: () => readonly RecordedFacilitatorRequest[];
  getSettledNonces: () => readonly string[];
  reset: () => void;
  close: () => Promise<void>;
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function extractPayer(paymentPayload: Record<string, unknown> | undefined): string {
  const inner = paymentPayload?.payload as Record<string, unknown> | undefined;
  const auth = inner?.authorization as Record<string, unknown> | undefined;
  if (typeof auth?.from === "string" && auth.from) return auth.from;
  if (typeof auth?.address === "string" && auth.address) return auth.address;
  if (typeof paymentPayload?.clientAddress === "string" && paymentPayload.clientAddress) {
    return paymentPayload.clientAddress;
  }
  return "GBUYER_MOCK";
}

function extractReplayKey(paymentPayload: Record<string, unknown> | undefined): string | null {
  const inner = paymentPayload?.payload as Record<string, unknown> | undefined;
  const auth = inner?.authorization as Record<string, unknown> | undefined;
  if (typeof auth?.nonce === "string" && auth.nonce) return auth.nonce;
  if (typeof inner?.transaction === "string" && inner.transaction) return inner.transaction;
  return null;
}

function extractExpiresAt(paymentPayload: Record<string, unknown> | undefined): number | null {
  const inner = paymentPayload?.payload as Record<string, unknown> | undefined;
  const auth = inner?.authorization as Record<string, unknown> | undefined;
  return typeof auth?.expiresAt === "number" ? auth.expiresAt : null;
}

/**
 * Decode a `PAYMENT-REQUIRED` base64 header from a 402 response and build a
 * signed v2 `PAYMENT-SIGNATURE` header accepted by `@x402/express` and this
 * mock facilitator.
 */
export function buildSignedPaymentHeader(
  paymentRequiredHeader: string,
  options: {
    payer?: string;
    nonce?: string;
    expiresAt?: number;
    transaction?: string;
  } = {},
): string {
  const required = JSON.parse(
    Buffer.from(paymentRequiredHeader, "base64").toString("utf8"),
  ) as {
    x402Version?: number;
    accepts?: Array<Record<string, unknown>>;
    resource?: Record<string, unknown>;
  };

  const accepted = required.accepts?.[0];
  if (!accepted) {
    throw new Error("PAYMENT-REQUIRED header did not advertise any accepted payment requirements");
  }

  const payer = options.payer ?? "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7";
  const nonce = options.nonce ?? `nonce-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const expiresAt = options.expiresAt ?? Math.floor(Date.now() / 1000) + 300;
  const transaction = options.transaction ?? `signed-xdr-${nonce}`;

  const payload = {
    x402Version: required.x402Version ?? 2,
    ...(required.resource ? { resource: required.resource } : {}),
    accepted,
    payload: {
      transaction,
      authorization: {
        from: payer,
        nonce,
        expiresAt,
      },
    },
  };

  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
}

/**
 * Start an in-process HTTP mock x402 facilitator server bound to `127.0.0.1:0`.
 * Supports `/supported`, `/verify`, and `/settle` matching `@x402/core`'s
 * `HTTPFacilitatorClient` wire protocol without external network dependencies.
 */
export async function startMockFacilitator(
  options: MockFacilitatorOptions = {},
): Promise<MockFacilitatorServer> {
  const networks = options.networks ?? ["stellar:testnet"];
  let verifyScenario: FacilitatorScenario = options.verifyScenario ?? "valid";
  let settleScenario: FacilitatorScenario = options.settleScenario ?? "valid";
  let timeoutDelayMs = options.timeoutDelayMs ?? 600;

  const verifyQueue: FacilitatorScenario[] = [];
  const settleQueue: FacilitatorScenario[] = [];
  const requests: RecordedFacilitatorRequest[] = [];
  const settledNonces = new Set<string>();
  const payerBalances = new Map<string, bigint>();
  let txCounter = 0;

  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url ?? "/").split("?")[0];
    const method = req.method ?? "GET";

    if (method === "GET" && path === "/supported") {
      requests.push({ endpoint: "supported", method, timestamp: Date.now() });
      sendJson(res, 200, {
        kinds: networks.map((network) => ({
          x402Version: 2,
          scheme: "exact",
          network,
          extra: { areFeesSponsored: true },
        })),
        extensions: [],
        signers: {},
      });
      return;
    }

    if (method === "POST" && path === "/verify") {
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch {
        sendJson(res, 400, { error: "Invalid JSON body" });
        return;
      }

      requests.push({ endpoint: "verify", method, body, timestamp: Date.now() });
      const activeScenario = verifyQueue.shift() ?? verifyScenario;

      if (activeScenario === "timeout") {
        await new Promise((r) => setTimeout(r, timeoutDelayMs));
        if (!res.destroyed && !res.writableEnded) {
          sendJson(res, 504, { error: "Facilitator verify timed out" });
        }
        return;
      }

      if (activeScenario === "facilitator_500") {
        sendJson(res, 500, { error: "Facilitator internal server error" });
        return;
      }

      const paymentPayload = body.paymentPayload as Record<string, unknown> | undefined;
      const paymentRequirements = body.paymentRequirements as Record<string, unknown> | undefined;
      const payer = extractPayer(paymentPayload);

      if (activeScenario === "insufficient_funds") {
        sendJson(res, 200, {
          isValid: false,
          invalidReason: "insufficient_funds",
          invalidMessage: "Payer has insufficient USDC balance",
          payer,
        });
        return;
      }

      if (activeScenario === "expired_authorization") {
        sendJson(res, 200, {
          isValid: false,
          invalidReason: "authorization_expired",
          invalidMessage: "Payment authorization has expired",
          payer,
        });
        return;
      }

      // Check authorization expiry timestamp embedded in payload
      const expiresAt = extractExpiresAt(paymentPayload);
      if (expiresAt !== null && expiresAt < Math.floor(Date.now() / 1000)) {
        sendJson(res, 200, {
          isValid: false,
          invalidReason: "authorization_expired",
          invalidMessage: "Payment authorization has expired",
          payer,
        });
        return;
      }

      // Check duplicate payment replay
      const replayKey = extractReplayKey(paymentPayload);
      if (replayKey && settledNonces.has(replayKey)) {
        sendJson(res, 200, {
          isValid: false,
          invalidReason: "duplicate_payment_replay",
          invalidMessage: "Payment authorization has already been settled",
          payer,
        });
        return;
      }

      // Check optional mock payer balance
      const configuredBalance = payerBalances.get(payer);
      const requiredAmount =
        typeof paymentRequirements?.amount === "string"
          ? BigInt(paymentRequirements.amount)
          : 0n;
      if (configuredBalance !== undefined && configuredBalance < requiredAmount) {
        sendJson(res, 200, {
          isValid: false,
          invalidReason: "insufficient_funds",
          invalidMessage: "Payer has insufficient USDC balance",
          payer,
        });
        return;
      }

      sendJson(res, 200, {
        isValid: true,
        payer,
      });
      return;
    }

    if (method === "POST" && path === "/settle") {
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch {
        sendJson(res, 400, { error: "Invalid JSON body" });
        return;
      }

      requests.push({ endpoint: "settle", method, body, timestamp: Date.now() });
      const activeScenario = settleQueue.shift() ?? settleScenario;

      if (activeScenario === "timeout") {
        await new Promise((r) => setTimeout(r, timeoutDelayMs));
        if (!res.destroyed && !res.writableEnded) {
          sendJson(res, 504, { error: "Facilitator settle timed out" });
        }
        return;
      }

      if (activeScenario === "facilitator_500") {
        sendJson(res, 500, { error: "Facilitator settlement internal error" });
        return;
      }

      const paymentPayload = body.paymentPayload as Record<string, unknown> | undefined;
      const paymentRequirements = body.paymentRequirements as Record<string, unknown> | undefined;
      const payer = extractPayer(paymentPayload);
      const network =
        typeof paymentRequirements?.network === "string"
          ? paymentRequirements.network
          : networks[0];
      const amount =
        typeof paymentRequirements?.amount === "string" ? paymentRequirements.amount : undefined;

      const replayKey = extractReplayKey(paymentPayload);
      if (replayKey && settledNonces.has(replayKey)) {
        sendJson(res, 200, {
          success: false,
          errorReason: "duplicate_payment_replay",
          errorMessage: "Payment authorization has already been settled",
          payer,
          transaction: "",
          network,
        });
        return;
      }

      if (replayKey) {
        settledNonces.add(replayKey);
      }

      // Deduct balance if tracked
      const currentBalance = payerBalances.get(payer);
      if (currentBalance !== undefined && amount) {
        const debit = BigInt(amount);
        payerBalances.set(payer, currentBalance >= debit ? currentBalance - debit : 0n);
      }

      txCounter++;
      sendJson(res, 200, {
        success: true,
        payer,
        transaction: `mock_stellar_tx_${String(txCounter).padStart(6, "0")}`,
        network,
        ...(amount ? { amount } : {}),
      });
      return;
    }

    sendJson(res, 404, { error: `Unknown facilitator route: ${method} ${path}` });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const port = addr.port;
  const url = `http://127.0.0.1:${port}`;

  return {
    url,
    port,
    setScenario(scenario) {
      verifyScenario = scenario;
    },
    setSettleScenario(scenario) {
      settleScenario = scenario;
    },
    enqueueVerifyScenario(scenario) {
      verifyQueue.push(scenario);
    },
    enqueueSettleScenario(scenario) {
      settleQueue.push(scenario);
    },
    setTimeoutDelayMs(ms) {
      timeoutDelayMs = ms;
    },
    setPayerBalance(payer, stroops) {
      payerBalances.set(payer, stroops);
    },
    getRequests() {
      return [...requests];
    },
    getSettledNonces() {
      return [...settledNonces];
    },
    reset() {
      verifyScenario = options.verifyScenario ?? "valid";
      settleScenario = options.settleScenario ?? "valid";
      timeoutDelayMs = options.timeoutDelayMs ?? 600;
      verifyQueue.length = 0;
      settleQueue.length = 0;
      requests.length = 0;
      settledNonces.clear();
      payerBalances.clear();
      txCounter = 0;
    },
    close() {
      return new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
