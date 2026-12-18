# ADR: Hybrid Postgres + Soroban Source-of-Truth & Conflict Resolution

| Field       | Value                                                        |
| ----------- | ------------------------------------------------------------ |
| **Status**  | Accepted                                                     |
| **Date**    | 2026-12-18                                                   |
| **Issue**   | [#463](https://github.com/Gospelsam019/mindvault/issues/463) |
| **Authors** | MindVault Contributors                                       |

---

## Context

MindVault maintains resource state across two persistence tiers:

1. **On-chain (`vault-registry` Soroban contract):** Stores `DataKey::Resource(id)` (`creator`, `price` in 7-decimal `i128` USDC base units, `metadata`, `content_hash`, `listed`, `state`, `tags`, `verified`, `frozen`, `royalty_recipient`, `schema_version`, `version`) alongside insertion-ordered and creator/tag indexes.
2. **Off-chain (Supabase Postgres + Supabase Storage):** Stores `publishers`, `resources`, `verifications`, and `payments` (`server/src/db/schema.ts`), plus private file blobs in `SUPABASE_STORAGE_BUCKET` (`server/src/storage/supabaseStorage.ts`).

Soroban storage does not support SQL full-text search, arbitrary multi-filter sorting, or private credential storage, and querying Soroban RPC per catalog render is slow. Conversely, relying solely on Postgres for prices and ownership would allow off-chain bugs or stale rows to overcharge or misroute buyer USDC payments. MindVault therefore needs an explicit **source-of-truth boundary** and a deterministic **conflict-resolution rule** when Postgres and Soroban disagree.

---

## Decision Drivers

- **Zero silent mispricing:** A buyer must never receive an HTTP 402 payment challenge whose price disagrees with the on-chain `vault-registry` contract.
- **Fast catalog discovery:** `GET /resources` must support search, price-range, resource-type, tag, and verification filters with sub-50 ms database queries and short-lived caching.
- **Creator-direct mutations:** Creators can update prices, metadata, tags, listing status, or ownership directly on-chain (or via signed XDR), and Postgres must converge without manual intervention.
- **Detectable drift:** Any remaining divergence between Postgres and Soroban must be observable and repairable by operators.

---

## Decision

MindVault adopts an asymmetric **hybrid source-of-truth architecture** with **fail-closed conflict resolution** on the payment path:

### 1. Canonical Ownership Boundary

| Domain                                                                                                        | Canonical Source of Truth       | Cached / Derived Copy                                                                |
| ------------------------------------------------------------------------------------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------ |
| Resource ownership (`creator`), `price`, `listed`/`state`, `tags`, `verified`, `metadata`/`frozen`            | **Soroban `vault-registry`**    | Postgres `resources` (`wallet_address`, `price`, `listed`, `tags`, `onchain_status`) |
| Uploaded file bytes, thumbnails, `externalUrl`, `title`, `description`, `mimeType`                            | **Supabase Postgres + Storage** | `metadata` JSON/pointer anchored on-chain                                            |
| Publisher API keys (`apiKeyHash`), verification details (`verifications`), HTTP 402 payment logs (`payments`) | **Supabase Postgres**           | None (off-chain only)                                                                |

### 2. Conflict-Resolution Rule at Paywall Time (`dynamicPaywall`)

Before serving a `402 Payment Required` challenge on `GET /resources/:id`, `dynamicPaywall` (`server/src/middleware/dynamicPaywall.ts`) enforces a strict **fail-closed check**:

1. Look up the row in Postgres (`resources`). If missing or `!resource.listed`, return **`404`**.
2. Query `getOnChainPrice(resourceId)` (`server/src/lib/stellarRegistry.ts`, backed by a 5-minute `DEFAULT_TTL_MS` in-memory `PriceCache` and fixed 7-decimal `stroopsToUsdc` normalization).
   - **Rule A — Chain / RPC unavailable or resource missing on-chain (`OnChainLookupError`):**
     Log `paywall_chain_lookup_failed` and **refuse the request with `HTTP 503` (`{ "error": "chain_unavailable" }`)**. The paywall **never** silently falls back to the Postgres price when `getOnChainPrice` fails.
   - **Rule B — Postgres price disagrees with Soroban price (`normalizeUsdcPrice(resource.price) !== onChainPrice`):**
     Log `paywall_price_mismatch` (recording `dbPrice`, `chainPrice`, `publisherWallet`, and `onChainCreator`) and **refuse the request with `HTTP 409` (`{ "error": "price_mismatch" }`)**. Neither side silently wins; the endpoint refuses to charge until the mismatch is reconciled.
3. **Rule C — Chain and DB agree (`onchainStatus === "registered"`):**
   Fetch the live `Resource` via `getResource(resourceId)` to convert `onchainResource.price` to USDC (`finalPrice`), cache the `@x402/express` `paymentMiddleware` for `60_000` ms (`CACHE_TTL_MS`) keyed by `${resourceId}:${finalPrice}`, and proceed with the 402 challenge/settlement.

### 3. Write & Convergence Mechanisms

| Path                                                            | Behaviour                                                                                                                                                                                                                                                                            |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Catalog reads (`GET /resources`, `GET /resources/:id/meta`)** | Served from Postgres + short-lived in-memory caches (`CATALOG_CACHE_TTL_MS`, default `10_000` ms; `CATALOG_CACHE_MAX_KEYS`, default `200`), invalidated on server mutations (`invalidateReads` in `server/src/services/resourceService.ts`).                                         |
| **Creator-signed mutations (`register`, `price`, `ownership`)** | Server waits up to 30s (`submitSignedTx` / polling in `server/src/routes/resources.ts`) for Soroban `SUCCESS` before updating Postgres `onchainStatus`, `price`, or `walletAddress`.                                                                                                 |
| **Dual delist (`DELETE /resources/:id`)**                       | Postgres sets `listed = false` immediately (authoritative for discovery); `delistOnChain(id)` executes best-effort on Soroban and logs failures (`delist_onchain_sync`) without blocking the API response (see [`delist-strategy-decision.md`](delist-strategy-decision.md)).        |
| **On-chain → Postgres sync (`eventListener.ts`)**               | Polls Soroban RPC `getEvents` every `30_000` ms (`POLL_INTERVAL_MS`, `EVENT_PAGE_LIMIT = 100`) from `server/last-processed-ledger.json` and applies idempotent Postgres updates for `register`, `setprice`, `settags`, `transfer`, and `setlisted` (`updmeta` is currently a no-op). |
| **Stuck registration recovery (`retryPendingWorker.ts`)**       | Runs every `60_000` ms for rows with `onchain_status = 'pending'` older than 5 minutes; checks `resourceExists(id)` first (marking `"registered"` if landed), retries up to `3` times (`MAX_RETRY_ATTEMPTS`), then marks `"failed"`.                                                 |
| **Drift detection (`reconcile.ts`)**                            | Read-only CLI (`pnpm reconcile`) compares every `onchain_status = 'registered'` row against Soroban `get(id)` and `count()`, flagging `PRICE MISMATCH`, `OWNER MISMATCH`, `MISSING ON-CHAIN`, `MISSING IN DB`, and `LISTING DRIFT` (exit code `1`).                                  |

---

## Consequences

### Positive

- **Payment safety:** Buyers cannot be charged an outdated DB price when a creator updates their price on-chain (`409 price_mismatch`), nor can an unlisted/compromised RPC state silently serve unverified prices (`503 chain_unavailable`).
- **Query performance:** Catalog browsing, search, and pagination hit indexed Postgres tables (`idx_resources_catalog_filter_sort`, `idx_resources_publisher_id`, `idx_resources_verification_status`) and bounded TTL caches without Soroban RPC fan-out.
- **Eventual convergence:** Direct on-chain calls (from MCP or custom SDK clients) sync back into Postgres automatically via `eventListener.ts`.

### Negative / Operational Mitigations

- **RPC dependency on purchases:** A Soroban RPC outage causes `GET /resources/:id` to return `503 chain_unavailable` even if Postgres and Supabase Storage are healthy.
- **Bounded cache staleness:** `getOnChainPrice` (`5` min TTL) and `dynamicPaywall` (`60` s `middlewareCache`) mean an immediate on-chain `set_price` outside the server API can trigger a brief `409` or cached-price window until caches expire or the event listener updates Postgres.
- **RPC event retention limit (~24h):** If `eventListener.ts` falls behind Soroban RPC's ~17,280-ledger retention window, operators must rewind `server/last-processed-ledger.json` and run `cd server && pnpm reconcile` (see [`docs/incident-response-runbook.md`](incident-response-runbook.md#playbook-3-eventlistener-ledger-rewind--reconciliation)).

---

## References

- [`server/src/middleware/dynamicPaywall.ts`](../server/src/middleware/dynamicPaywall.ts) — fail-closed price comparison (`409` / `503`)
- [`server/src/lib/stellarRegistry.ts`](../server/src/lib/stellarRegistry.ts) — `PriceCache`, `stroopsToUsdc`, `normalizeUsdcPrice`
- [`server/src/workers/eventListener.ts`](../server/src/workers/eventListener.ts) — Soroban → Postgres event indexer
- [`server/src/workers/retryPendingWorker.ts`](../server/src/workers/retryPendingWorker.ts) — pending registration retry worker
- [`server/scripts/reconcile.ts`](../server/scripts/reconcile.ts) — read-only DB ↔ chain reconciliation
- [`docs/reconciliation.md`](reconciliation.md) — operator reconciliation guide
- [`docs/delist-strategy-decision.md`](delist-strategy-decision.md) — dual delist decision
