# ADR: x402 Facilitator Settlement & Direct P2P USDC Flow

| Field       | Value                                                        |
| ----------- | ------------------------------------------------------------ |
| **Status**  | Accepted                                                     |
| **Date**    | 2026-12-18                                                   |
| **Issue**   | [#463](https://github.com/Gospelsam019/mindvault/issues/463) |
| **Authors** | MindVault Contributors                                       |

---

## Context

MindVault gates two HTTP endpoints behind **HTTP 402 Payment Required** using the [x402 protocol](https://www.x402.org/):

1. `GET /resources/:id` (`server/src/routes/resources.ts`, guarded by `dynamicPaywall` in `server/src/middleware/dynamicPaywall.ts`) — charges the resource's listed USDC price and routes funds to the creator's Stellar wallet (`resource.walletAddress`).
2. `POST /verify-content` (`server/src/routes/verify.ts`, guarded by `verifyPaywall`) — charges `config.VERIFICATION_PRICE` (default `"0.10"` USDC) and routes funds to the platform wallet (`config.PAY_TO`).

To accept Soroban USDC payments over HTTP without requiring buyers to create MindVault accounts or deposit funds into a platform wallet, MindVault had to decide **who verifies payment authorizations, who submits settlement transactions to Stellar, and where funds flow**.

---

## Decision Drivers

- **Non-custodial payouts:** MindVault should never hold creator earnings or buyer deposits in a server-controlled hot wallet.
- **Protocol interoperability:** Browser users (`@x402/fetch` + Freighter), Node scripts, and AI agents (`@mindvault/mcp`) should speak one standard HTTP 402 handshake (`PAYMENT-REQUIRED` → `X-Payment` → `x-payment-response`).
- **Network parity:** The same flow must work identically on `stellar:testnet` and `stellar:pubnet` via configuration.
- **Operational observability:** Every verify/settle call must produce structured logs correlated with the incoming HTTP request ID and fail within bounded timeouts (`REQUEST_TIMEOUT_MS`).

---

## Options Evaluated

### Option A: Server-Custodied Settlement (Direct Soroban Submission by API)

The Express server implements its own x402 verification and submits USDC SAC transfers directly to Soroban RPC using a funded server fee-payer keypair.

- **Pros:** Zero external facilitator dependency.
- **Cons:** Couples Express API availability to Stellar fee-payer balance management, nonce/sequence contention, and transaction-retry logic; duplicates `@x402/core` / `@x402/stellar` protocol verification.

### Option B: External x402 Facilitator with Direct P2P USDC Transfers (Chosen)

Delegate `verify` and `settle` RPC calls to a configurable x402 facilitator (`FACILITATOR_URL`, default `https://www.x402.org/facilitator`) through `@x402/express` and `@x402/stellar`'s `ExactStellarScheme`, while setting `payTo` directly to the creator's wallet (or `PAY_TO` for verification).

- **Pros:** Non-custodial buyer → recipient USDC settlement; zero fee-payer key management on the Express server for buyer purchases; clean separation between payment rail (`FACILITATOR_URL` + USDC SAC) and catalog state (`vault-registry`).
- **Cons:** Runtime availability of paid endpoints depends on `FACILITATOR_URL`; server trusts the facilitator's `verify` / `settle` response before serving content.

---

## Decision

MindVault adopts **Option B: External x402 Facilitator with Direct P2P USDC Settlement**:

1. **Shared resource server (`server/src/lib/x402.ts`):**
   - Instantiates a single `HTTPFacilitatorClient` wrapped by `createLoggingFacilitatorClient(config.FACILITATOR_URL)` (`server/src/lib/loggingFacilitator.ts`).
   - Registers `ExactStellarScheme` on `sharedX402ResourceServer` for `config.NETWORK` (`stellar:testnet` or `stellar:pubnet`).
2. **Direct-to-recipient `payTo`:**
   - `dynamicPaywall` (`server/src/middleware/dynamicPaywall.ts`) configures `@x402/express` `paymentMiddleware` per resource with `scheme: "exact"`, `network: config.NETWORK`, `payTo: resource.walletAddress`, and `price: finalPrice` (verified against Soroban — see [`adr-hybrid-db-soroban-consistency.md`](adr-hybrid-db-soroban-consistency.md)).
   - `verifyPaywall` (`server/src/routes/verify.ts`) configures `POST /verify-content` with `payTo: config.PAY_TO` and `price: $${config.VERIFICATION_PRICE}`.
   - MindVault takes **no intermediary custody** and **no runtime cut** at the HTTP 402 settlement layer.
3. **Structured observability & best-effort audit trail:**
   - `createLoggingFacilitatorClient` logs `x402_verify` (`start` / `complete` / `error`) and `x402_settle` (`start` / `complete` / `error` with `transaction` / `txHash`) via Pino.
   - After `dynamicPaywall` succeeds, `GET /resources/:id` extracts the payer address using `parsePayerFromXPayment(paymentHeader)` (`server/src/lib/parseXPayment.ts`, falling back to `"unknown"` if unparseable so paid delivery is never blocked) and writes an audit row to `payments` (`server/src/db/schema.ts`).
4. **Decoupling from on-chain receipt/fee primitives:**
   - The `vault-registry` contract exposes settler-gated payment receipt and lease-settlement methods (`record_payment`, `record_payment_idempotent`, `settle_payment`, `anchor_purchase_receipt`) plus `FeeConfig` metadata (`adr-fee-config.md`). Those on-chain records are orthogonal to the runtime HTTP 402 middleware and can be paused independently via `set_payments_paused` without changing the x402 wire format.

---

## Consequences

### Positive

- **Zero custody risk:** Compromising the Express API server cannot drain creator earnings or buyer wallets; the server only ever holds `AGENT_SECRET_KEY` (verification/agent operations) and `REGISTRY_SECRET_KEY` (legacy/admin fallback).
- **Consistent client integration:** Browser buyers (`web/src/lib/x402Buy.ts`), CLI scripts, and `@mindvault/mcp` (`mindvault_buy`) all use `@x402/fetch` + `ExactStellarScheme`.
- **Portable facilitator endpoint:** Operators can point `FACILITATOR_URL` at a self-hosted or commercial x402 facilitator without modifying contract or client code.

### Negative / Operational Mitigations

- **Facilitator availability dependency:** If `FACILITATOR_URL` is unreachable or slow, paid routes fail or time out after `REQUEST_TIMEOUT_MS` (default `30_000` ms).
  - _Mitigation:_ Operators verify `${FACILITATOR_URL}/supported`, inspect `x402_verify` / `x402_settle` logs, and fail over `FACILITATOR_URL` per [`docs/incident-response-runbook.md`](incident-response-runbook.md#44-x402-facilitator-outage-facilitator_url).
- **No automatic HTTP-layer refunds:** Direct P2P USDC settlement is final once confirmed on Stellar.
  - _Mitigation:_ Refund/escrow mechanisms and on-chain refund receipts are handled separately (see [`adr-refund-escrow-mechanism.md`](adr-refund-escrow-mechanism.md) and `record_creator_refund` / `record_admin_refund`).

---

## References

- [`server/src/lib/x402.ts`](../server/src/lib/x402.ts) — shared `x402ResourceServer` and `ExactStellarScheme` registration
- [`server/src/lib/loggingFacilitator.ts`](../server/src/lib/loggingFacilitator.ts) — facilitator verify/settle logging wrapper
- [`server/src/middleware/dynamicPaywall.ts`](../server/src/middleware/dynamicPaywall.ts) — resource paywall middleware
- [`server/src/routes/verify.ts`](../server/src/routes/verify.ts) — verification paywall route
- [`docs/x402-sequence-diagram.md`](x402-sequence-diagram.md) — full HTTP 402 sequence diagram
- [`docs/x402-payment-troubleshooting.md`](x402-payment-troubleshooting.md) — payment debugging guide
- [`docs/incident-response-runbook.md`](incident-response-runbook.md) — facilitator failover & pause procedures
