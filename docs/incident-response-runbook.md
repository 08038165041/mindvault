# Disaster Recovery & Incident Response Runbook

Step-by-step operator playbooks for containing and recovering from production incidents across the MindVault stack: the `vault-registry` Soroban smart contract, the Express API server (`server/`), Supabase Postgres & Storage, the x402 payment facilitator, and the MCP server (`@mindvault/mcp`).

For initial environment provisioning and deployment, see [`deployment-runbook.md`](deployment-runbook.md) and [`mainnet-deployment-checklist.md`](mainnet-deployment-checklist.md).

---

## Table of Contents

- [Severity Classification Matrix](#severity-classification-matrix)
- [Incident Roles & Escalation](#incident-roles--escalation)
- [Playbook 1: Emergency Contract Pause & Scoped Payment Pause](#playbook-1-emergency-contract-pause--scoped-payment-pause)
- [Playbook 2: Admin, Verifier, Settler, Moderator & Agent Key Rotation](#playbook-2-admin-verifier-settler-moderator--agent-key-rotation)
- [Playbook 3: `eventListener` Ledger Rewind & Reconciliation](#playbook-3-eventlistener-ledger-rewind--reconciliation)
- [Playbook 4: Supabase Storage, Postgres & x402 Facilitator Failover](#playbook-4-supabase-storage-postgres--x402-facilitator-failover)
- [Pre-Unpause Verification Gate](#pre-unpause-verification-gate)
- [Post-Incident Checklist](#post-incident-checklist)

---

## Severity Classification Matrix

| Severity  | Definition                                                                                                          | Examples                                                                                                                                                                                              | Initial Response SLA  | Update Cadence | Containment Action                                                                               |
| --------- | ------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- | -------------- | ------------------------------------------------------------------------------------------------ |
| **SEV-1** | Active security compromise, unauthorized fund movement, or complete production outage affecting all buyers/creators | Compromised contract `admin`, `verifier`, `settler`, `AGENT_SECRET_KEY`, `REGISTRY_SECRET_KEY`, or `SUPABASE_SERVICE_KEY`; active contract exploit; total Postgres/API outage                         | **< 15 min**          | Every 30 min   | Immediate `set_paused` or `set_payments_paused`, key rotation, traffic/credential revocation     |
| **SEV-2** | Major degradation where purchases, publishing, or settlement fail for a significant subset of users                 | `FACILITATOR_URL` outage causing x402 settlement errors; Soroban RPC outage causing `503 chain_unavailable` on `dynamicPaywall`; Supabase Storage downloads failing; `eventListener` stalled > 1 hour | **< 30 min**          | Every 60 min   | Scoped payment pause (if settlement state uncertain), RPC/DB failover, ledger rewind & reconcile |
| **SEV-3** | Partial degradation with workaround or bounded blast radius                                                         | Single-resource `409 price_mismatch`; `retryPendingWorker` rows stuck in `failed`; elevated OpenRouter verification latency; isolated MCP client failure                                              | **< 4 hours**         | Every 4 hours  | Targeted reconciliation, manual DB/chain sync, rate-limit adjustment                             |
| **SEV-4** | Low-impact anomaly or non-urgent operational drift                                                                  | Minor metric/tracing export drop (`OTEL_EXPORTER_OTLP_ENDPOINT`); non-critical warning in `mindvault_check_bindings`; stale offline MCP catalog cache                                                 | **Next business day** | Daily          | Scheduled maintenance ticket and verification                                                    |

---

## Incident Roles & Escalation

1. **Incident Commander (IC):** Owns severity classification, declares pause/unpause decisions, and signs off on the [Pre-Unpause Verification Gate](#pre-unpause-verification-gate).
2. **On-Chain Operator:** Holds hardware/multisig signing access for `admin`, `recovery_admin`, or `REGISTRY_SECRET_KEY`; executes `stellar contract invoke` commands.
3. **Infrastructure Operator:** Manages `server/.env` secrets, hosting platform restarts, Supabase Postgres/Storage failover, and `server/last-processed-ledger.json` recovery.
4. **Communications Lead:** Posts status updates to stakeholders and tracks the incident timeline for the postmortem.

### Shared Shell Variables

Before running any `stellar` CLI command below, export your target network variables and confirm them before signing:

```bash
# Mainnet (use --network testnet and testnet RPC for staging/testnet)
export STELLAR_NETWORK=mainnet
export VAULT_REGISTRY_CONTRACT_ID="C..."          # Your deployed vault-registry ID
export SOROBAN_RPC_URL="https://soroban.stellar.org"
export ADMIN_IDENTITY="mv-admin"                  # Local stellar CLI key identity for admin
export ADMIN_ADDRESS="$(stellar keys address "$ADMIN_IDENTITY")"
export SERVER_BASE_URL="https://api.mindvault.example.com"
```

> [!CAUTION]
> Always double-check `STELLAR_NETWORK` and `VAULT_REGISTRY_CONTRACT_ID` before submitting any state-changing transaction. Call `registry_info` first to verify you are targeting the intended contract and network.

---

## Playbook 1: Emergency Contract Pause & Scoped Payment Pause

The `vault-registry` contract supports two independent pause controls:

| Scope                     | Entrypoint                                                          | What Is Blocked (`Error::ContractPaused`, code `40`)                                                                                                                                                                                                                                                                                                                                                                      | What Stays Operational                                                                                                                                                                                                 |
| ------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Global Registry Pause** | `set_paused(admin, true)` or `set_paused_until(admin, pause_until)` | All state-changing registry mutations (`register*`, `set_price*`, `update_metadata`, `set_tags`, `transfer_ownership`, `set_listed`, `delist`, `repair_index*`, payments, refunds, leases, anchors)                                                                                                                                                                                                                       | All read-only methods (`get`, `list*`, `is_paused`, `admin`, `registry_info`), plus emergency recovery (`recover_admin`, `rotate_verifier`, `reset_verifier`, `set_paused`, `set_paused_until`, `set_payments_paused`) |
| **Scoped Payment Pause**  | `set_payments_paused(admin, true)`                                  | Payment, refund, purchase-receipt anchor, and lease write paths (`record_payment`, `record_payment_idempotent`, `settle_payment`, `record_creator_refund`, `record_admin_refund`, `anchor_purchase_receipt`, `attempt_anchor_purchase_receipt`, `retry_anchor_purchase_receipt`, `override_purchase_receipt_anchor`, `record_anchor_failure`, `buy_lease`, `renew_lease`, `record_lease`, `settle_lease`, `revoke_lease`) | Catalog management (`register`, `set_price`, `update_metadata`, `set_listed`, `delist`, `transfer_ownership`) and all read-only calls                                                                                  |

> [!NOTE]
> MindVault x402 USDC transfers flow through the x402 facilitator (`FACILITATOR_URL`) and the Soroban USDC SAC rather than directly through `vault-registry`. Pausing the contract halts on-chain registry state and receipt/lease recording, but to stop HTTP 402 paywall settlement immediately you must **also** contain traffic at the server/reverse-proxy layer or rotate/disable paywalled routes if a facilitator exploit is active.

### 1.1 Check Current Pause State

```bash
stellar contract invoke \
  --id "$VAULT_REGISTRY_CONTRACT_ID" \
  --network "$STELLAR_NETWORK" \
  -- \
  is_paused
```

Expected output (normal operation):

```text
false
```

Check scoped payment pause and any active scheduled pause deadline:

```bash
stellar contract invoke \
  --id "$VAULT_REGISTRY_CONTRACT_ID" \
  --network "$STELLAR_NETWORK" \
  -- \
  is_payments_paused

stellar contract invoke \
  --id "$VAULT_REGISTRY_CONTRACT_ID" \
  --network "$STELLAR_NETWORK" \
  -- \
  pause_until
```

Expected output (normal operation):

```text
false
null
```

### 1.2 Trigger an Indefinite Global Emergency Pause (SEV-1)

Use `set_paused` when an active exploit, admin/verifier compromise, or uncontained corruption threatens registry integrity.

```bash
stellar contract invoke \
  --id "$VAULT_REGISTRY_CONTRACT_ID" \
  --source "$ADMIN_IDENTITY" \
  --network "$STELLAR_NETWORK" \
  -- \
  set_paused \
  --admin "$ADMIN_ADDRESS" \
  --paused true
```

Expected output:

```text
null
```

Confirm the pause took effect (emits event topic `("pause", admin)` with `(true, admin)`):

```bash
stellar contract invoke \
  --id "$VAULT_REGISTRY_CONTRACT_ID" \
  --network "$STELLAR_NETWORK" \
  -- \
  is_paused
```

Expected output:

```text
true
```

### 1.3 Trigger a Time-Bounded Maintenance Pause (`set_paused_until`)

Use `set_paused_until` for planned maintenance windows where automatic expiry is desired. `pause_until` is an absolute Unix timestamp in **seconds** compared against the ledger clock (`env.ledger().timestamp()`).

```bash
# Example: pause for 1 hour (3600 seconds) from now
PAUSE_UNTIL=$(( $(date +%s) + 3600 ))

stellar contract invoke \
  --id "$VAULT_REGISTRY_CONTRACT_ID" \
  --source "$ADMIN_IDENTITY" \
  --network "$STELLAR_NETWORK" \
  -- \
  set_paused_until \
  --admin "$ADMIN_ADDRESS" \
  --pause_until "$PAUSE_UNTIL"
```

Verify both `is_paused` and `pause_until`:

```bash
stellar contract invoke \
  --id "$VAULT_REGISTRY_CONTRACT_ID" \
  --network "$STELLAR_NETWORK" \
  -- \
  pause_until
```

Expected output:

```text
1760003600
```

> To resume early before `pause_until` expires, call `set_paused --admin "$ADMIN_ADDRESS" --paused false` (which clears `PauseUntil`) or `set_paused_until` with a timestamp `<= current_unix_time`.

### 1.4 Trigger a Scoped Payment Pause (SEV-1 / SEV-2)

Use `set_payments_paused` when the x402 facilitator, settler key, refund pipeline, or lease settlement is compromised or malfunctioning, while creators should remain able to manage catalog metadata and delist resources.

```bash
stellar contract invoke \
  --id "$VAULT_REGISTRY_CONTRACT_ID" \
  --source "$ADMIN_IDENTITY" \
  --network "$STELLAR_NETWORK" \
  -- \
  set_payments_paused \
  --admin "$ADMIN_ADDRESS" \
  --paused true
```

Confirm (emits event topic `("paypause", admin)` with `(true, admin)`):

```bash
stellar contract invoke \
  --id "$VAULT_REGISTRY_CONTRACT_ID" \
  --network "$STELLAR_NETWORK" \
  -- \
  is_payments_paused
```

Expected output:

```text
true
```

### 1.5 Server & MCP Containment Companion Steps

1. **MCP agents:** Restart autonomous agent processes with `MINDVAULT_READ_ONLY=1` so `tools/list` advertises only `readOnlyHint: true` tools and all mutation/payment tools are refused at dispatch.
2. **Server paywall:** Remember `server/src/middleware/dynamicPaywall.ts` fails closed:
   - Soroban RPC unreachable → returns `503` (`{ "error": "chain_unavailable" }`).
   - Postgres price disagrees with on-chain price → returns `409` (`{ "error": "price_mismatch" }`).
   - If the x402 facilitator itself is misbehaving, stop or maintenance-gate the Express server behind your load balancer until failover is verified.

---

## Playbook 2: Admin, Verifier, Settler, Moderator & Agent Key Rotation

### 2.1 Audit Active On-Chain Roles

Before rotating any key, inspect the current governance and role inventory:

```bash
# Primary admin, pending admin, and recovery admin
stellar contract invoke --id "$VAULT_REGISTRY_CONTRACT_ID" --network "$STELLAR_NETWORK" -- admin
stellar contract invoke --id "$VAULT_REGISTRY_CONTRACT_ID" --network "$STELLAR_NETWORK" -- pending_admin
stellar contract invoke --id "$VAULT_REGISTRY_CONTRACT_ID" --network "$STELLAR_NETWORK" -- pending_admin_expiry
stellar contract invoke --id "$VAULT_REGISTRY_CONTRACT_ID" --network "$STELLAR_NETWORK" -- recovery_admin

# List role members (role: Admin | Verifier | Moderator | Settler; limit max 20)
stellar contract invoke --id "$VAULT_REGISTRY_CONTRACT_ID" --network "$STELLAR_NETWORK" -- \
  list_role_members --role '"Verifier"' --cursor 0 --limit 20
stellar contract invoke --id "$VAULT_REGISTRY_CONTRACT_ID" --network "$STELLAR_NETWORK" -- \
  list_role_members --role '"Settler"' --cursor 0 --limit 20
stellar contract invoke --id "$VAULT_REGISTRY_CONTRACT_ID" --network "$STELLAR_NETWORK" -- \
  list_role_members --role '"Moderator"' --cursor 0 --limit 20
```

Expected output for `list_role_members`:

```json
{ "members": ["G..."], "next_cursor": null }
```

### 2.2 Emergency Admin Key Compromise / Loss (`recover_admin`)

If the primary `admin` key is lost or compromised, use the pre-configured `recovery_admin` key (`docs/admin-recovery-target-rules.md`). `recover_admin` **works even while the contract is paused**, replaces `admin` immediately without a waiting period, and clears any pending admin nomination.

**Target rules:** `new_admin` **must not** be the current `admin`, the `recovery_admin`, or a live `pending_admin` (otherwise the contract rejects with `Error::SameAdmin`, code `9`).

```bash
export RECOVERY_IDENTITY="mv-recovery-admin"
export NEW_ADMIN_ADDRESS="GNEWADMIN..."

# 1. Execute immediate admin recovery signed by recovery_admin
stellar contract invoke \
  --id "$VAULT_REGISTRY_CONTRACT_ID" \
  --source "$RECOVERY_IDENTITY" \
  --network "$STELLAR_NETWORK" \
  -- \
  recover_admin \
  --new_admin "$NEW_ADMIN_ADDRESS"

# 2. Verify new admin is active and pending_admin is cleared
stellar contract invoke --id "$VAULT_REGISTRY_CONTRACT_ID" --network "$STELLAR_NETWORK" -- admin
stellar contract invoke --id "$VAULT_REGISTRY_CONTRACT_ID" --network "$STELLAR_NETWORK" -- pending_admin
```

Expected output:

```text
"GNEWADMIN..."
null
```

### 2.3 Planned Admin Rotation (Two-Step Nomination)

For non-emergency rotation, `vault-registry` enforces a two-step handoff with a mandatory ledger gap (`ADMIN_NOMINATION_MIN_GAP = 17,280` ledgers, ~24 hours) and a 7-day expiry (`ADMIN_NOMINATION_DURATION = 120,960` ledgers):

```bash
# Step 1: Current admin nominates replacement (emits `nomadmin`)
stellar contract invoke \
  --id "$VAULT_REGISTRY_CONTRACT_ID" \
  --source "$ADMIN_IDENTITY" \
  --network "$STELLAR_NETWORK" \
  -- \
  nominate_new_admin \
  --new_admin "$NEW_ADMIN_ADDRESS"

# Check pending nominee and expiry ledger
stellar contract invoke --id "$VAULT_REGISTRY_CONTRACT_ID" --network "$STELLAR_NETWORK" -- pending_admin
stellar contract invoke --id "$VAULT_REGISTRY_CONTRACT_ID" --network "$STELLAR_NETWORK" -- pending_admin_expiry

# (Optional) Abort a bad or compromised nomination immediately (emits `nomcancel`):
stellar contract invoke \
  --id "$VAULT_REGISTRY_CONTRACT_ID" \
  --source "$ADMIN_IDENTITY" \
  --network "$STELLAR_NETWORK" \
  -- \
  cancel_admin_nomination

# Step 2: After >= 17,280 ledgers (~24h) and before pending_admin_expiry,
#         new admin accepts (emits `accadmin`):
stellar contract invoke \
  --id "$VAULT_REGISTRY_CONTRACT_ID" \
  --source mv-new-admin \
  --network "$STELLAR_NETWORK" \
  -- \
  accept_admin \
  --new_admin "$NEW_ADMIN_ADDRESS"
```

If the `recovery_admin` key itself must be rotated after admin recovery:

```bash
stellar contract invoke \
  --id "$VAULT_REGISTRY_CONTRACT_ID" \
  --source mv-new-admin \
  --network "$STELLAR_NETWORK" \
  -- \
  set_recovery_admin \
  --recovery_admin '"GNEWRECOVERY..."'
```

### 2.4 Verifier Key Compromise (Atomic Rotation)

`rotate_verifier` (and its alias `reset_verifier`) atomically revokes `old_verifier` and grants `new_verifier` in a single transaction, **and is allowed while the contract is paused**. It emits `rmverif`, `addverif`, and `verrot`.

```bash
export OLD_VERIFIER="GOLDVERIFIER..."
export NEW_VERIFIER="GNEWVERIFIER..."

stellar contract invoke \
  --id "$VAULT_REGISTRY_CONTRACT_ID" \
  --source "$ADMIN_IDENTITY" \
  --network "$STELLAR_NETWORK" \
  -- \
  rotate_verifier \
  --old_verifier "$OLD_VERIFIER" \
  --new_verifier "$NEW_VERIFIER"

# Verify old key is revoked and new key is active
stellar contract invoke --id "$VAULT_REGISTRY_CONTRACT_ID" --network "$STELLAR_NETWORK" -- \
  is_verifier --address "$OLD_VERIFIER"
stellar contract invoke --id "$VAULT_REGISTRY_CONTRACT_ID" --network "$STELLAR_NETWORK" -- \
  is_verifier --address "$NEW_VERIFIER"
```

Expected output:

```text
false
true
```

### 2.5 Settler or Moderator Key Compromise

Revoke first, then grant the replacement address:

```bash
# Settler rotation
stellar contract invoke --id "$VAULT_REGISTRY_CONTRACT_ID" --source "$ADMIN_IDENTITY" --network "$STELLAR_NETWORK" -- \
  remove_settler --settler "$OLD_SETTLER"
stellar contract invoke --id "$VAULT_REGISTRY_CONTRACT_ID" --source "$ADMIN_IDENTITY" --network "$STELLAR_NETWORK" -- \
  add_settler --settler "$NEW_SETTLER"
stellar contract invoke --id "$VAULT_REGISTRY_CONTRACT_ID" --network "$STELLAR_NETWORK" -- \
  is_settler --address "$OLD_SETTLER"   # expect: false
stellar contract invoke --id "$VAULT_REGISTRY_CONTRACT_ID" --network "$STELLAR_NETWORK" -- \
  is_settler --address "$NEW_SETTLER"   # expect: true

# Moderator rotation
stellar contract invoke --id "$VAULT_REGISTRY_CONTRACT_ID" --source "$ADMIN_IDENTITY" --network "$STELLAR_NETWORK" -- \
  remove_moderator --moderator "$OLD_MODERATOR"
stellar contract invoke --id "$VAULT_REGISTRY_CONTRACT_ID" --source "$ADMIN_IDENTITY" --network "$STELLAR_NETWORK" -- \
  add_moderator --moderator "$NEW_MODERATOR"
stellar contract invoke --id "$VAULT_REGISTRY_CONTRACT_ID" --network "$STELLAR_NETWORK" -- \
  is_moderator --address "$OLD_MODERATOR"   # expect: false
stellar contract invoke --id "$VAULT_REGISTRY_CONTRACT_ID" --network "$STELLAR_NETWORK" -- \
  is_moderator --address "$NEW_MODERATOR"   # expect: true
```

### 2.6 Server & Platform Agent Secret Rotation (`AGENT_SECRET_KEY`, `REGISTRY_SECRET_KEY`, API Keys)

When any server secret in `server/.env` is leaked (`AGENT_SECRET_KEY`, `REGISTRY_SECRET_KEY`, `OPENROUTER_API_KEY`, `SUPABASE_SERVICE_KEY`, `DATABASE_URL`, `METRICS_TOKEN`):

1. **Generate replacement Stellar keypair(s)** (for `AGENT_SECRET_KEY` and/or `REGISTRY_SECRET_KEY`):
   ```bash
   # Testnet (auto-funded via Friendbot):
   pnpm generate-wallet

   # Mainnet (generates key locally; fund XLM + USDC from treasury):
   stellar keys generate mv-agent-v2 --network mainnet
   stellar keys address mv-agent-v2
   ```
2. **Establish USDC trustline** on the new agent wallet (`AGENT_SECRET_KEY`):
   ```bash
   # Set AGENT_SECRET_KEY in environment, then run:
   pnpm --filter @mindvault/server setup-usdc
   ```
3. **Sweep funds** (remaining USDC and excess XLM) out of the compromised wallet to a clean treasury wallet.
4. **Rotate off-chain credentials** if affected:
   - `OPENROUTER_API_KEY` → revoke and recreate in OpenRouter dashboard.
   - `SUPABASE_SERVICE_KEY` → regenerate in Supabase **Settings → API** (note: invalidates all existing service-role clients immediately).
   - `DATABASE_URL` → reset Postgres password in Supabase **Settings → Database**.
   - `METRICS_TOKEN` → generate a new 32-byte random hex token (`openssl rand -hex 32`).
5. **Update secrets in your deployment platform** (or `server/.env`) and trigger a rolling restart. The server respects `GRACEFUL_SHUTDOWN_TIMEOUT_MS` (default `10000` ms) and immediately returns `503 shutting_down` from `GET /health/ready` while draining in-flight requests.
6. **Verify server health and balances:**
   ```bash
   curl -fsS "$SERVER_BASE_URL/health/ready" | jq .
   curl -fsS "$SERVER_BASE_URL/agent/status" | jq .
   ```
7. **For compromised MCP agent keys:**
   - Rotate publisher API key via the MCP tool `mindvault_rotate_publisher_key`.
   - Create a fresh agent wallet profile (`mindvault_use_profile` + `mindvault_setup_wallet`), sweep funds from the old wallet, and remove any `MINDVAULT_AGENT_SECRET` environment variable (prefer profile storage in `~/.mindvault/state.json`, never plaintext env vars).

---

## Playbook 3: `eventListener` Ledger Rewind & Reconciliation

`server/src/workers/eventListener.ts` polls Soroban RPC every `30,000` ms (`POLL_INTERVAL_MS`), fetching up to `100` contract events per page (`EVENT_PAGE_LIMIT`) for `config.REGISTRY_CONTRACT_ID` starting at the ledger stored in:

```text
server/last-processed-ledger.json
```

File schema:

```json
{ "lastLedger": 54321000 }
```

Synced contract event topics: `register`, `setprice`, `settags`, `transfer`, `setlisted` (`updmeta` is currently a no-op).

### 3.1 Diagnose a Stalled or Diverged Event Listener

1. Inspect server structured logs for `event_listener_poll_error`, `event_handler_error`, or `ledger_tracker_write_error`.
2. Compare the persisted cursor against the current Soroban ledger sequence:

```bash
# Current persisted cursor on the server host
cat server/last-processed-ledger.json

# Current network latest ledger from Soroban RPC
curl -fsS -X POST "$SOROBAN_RPC_URL" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"getLatestLedger"}' | jq .result.sequence
```

Expected output:

```json
{"lastLedger":54321000}
54321045
```

> [!IMPORTANT]
> Public Soroban RPC nodes retain contract events for roughly **24 hours (~17,280 ledgers)**. If `latestLedger - lastLedger` exceeds the RPC node's retention window, `getEvents` will fail with a start-ledger-out-of-range error — rewind to a ledger inside the retention window and run full reconciliation (`pnpm reconcile`) to close any historical gap.

### 3.2 Rewind `server/last-processed-ledger.json` Safely

All event handlers in `eventListener.ts` perform idempotent `UPDATE` statements (`onchainStatus`, `price`, `tags`, `walletAddress`, `listed`), so replaying a window of recent ledgers is safe.

```bash
# 1. Stop the MindVault server process so it does not overwrite the cursor file
#    (e.g. systemctl stop mindvault-server, or scale instance count to 0)

# 2. Back up the current cursor file
cp server/last-processed-ledger.json server/last-processed-ledger.json.bak.$(date +%s)

# 3. Choose target rewind ledger (e.g. 500 ledgers back, inside RPC retention)
LATEST_LEDGER=$(curl -fsS -X POST "$SOROBAN_RPC_URL" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"getLatestLedger"}' | jq -r .result.sequence)
TARGET_LEDGER=$(( LATEST_LEDGER - 500 ))

printf '{"lastLedger":%d}\n' "$TARGET_LEDGER" > server/last-processed-ledger.json
cat server/last-processed-ledger.json

# 4. Restart the server and watch logs for replay progress
#    Expect info logs: event_listener_start, event_register, event_setprice,
#    event_settags, event_transfer, event_setlisted
```

### 3.3 Run Full DB ↔ On-Chain Reconciliation

Whenever the gap exceeds Soroban RPC event retention, or after any crash/restore, run the read-only reconciliation tool (`docs/reconciliation.md`):

```bash
cd server
pnpm reconcile
# Or machine-readable JSON for incident logs:
pnpm reconcile -- --json
```

Expected output when fully synchronized (exit code `0`):

```text
========================================
MindVault Reconciliation Summary
Run at: 2026-12-17T20:00:00.000Z
Resources checked:      42
In sync:                42
Price mismatches:       0
Owner mismatches:       0
Missing on-chain:       0
Missing in DB:          0
Listing drift:          0
========================================
Result: ALL CLEAR
```

| Exit Code | Meaning                                                                                                           | Required Operator Action                                                                                                                  |
| --------- | ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `0`       | All registered DB resources match on-chain state                                                                  | None — safe to proceed to unpause gate                                                                                                    |
| `1`       | Discrepancies found (`PRICE MISMATCH`, `OWNER MISMATCH`, `MISSING ON-CHAIN`, `MISSING IN DB`, or `LISTING DRIFT`) | Resolve each item per [`docs/reconciliation.md#fixing-discrepancies`](reconciliation.md#fixing-discrepancies), then re-run until exit `0` |
| `2`       | Script failed (config error, Postgres unreachable, or RPC failure)                                                | Fix connectivity / `server/.env` and re-run                                                                                               |

### 3.4 Check Stuck `pending` Registrations (`retryPendingWorker`)

`server/src/workers/retryPendingWorker.ts` checks every `60` seconds for `resources` rows with `onchain_status = 'pending'` older than 5 minutes, retries up to `3` times, and marks exhausted rows as `failed`. During an RPC outage, rows may transition to `failed`:

```sql
-- Run against Postgres (read-only inspection)
SELECT id, title, wallet_address, price, onchain_status, onchain_tx_hash, created_at
FROM resources
WHERE onchain_status IN ('pending', 'failed')
ORDER BY created_at DESC
LIMIT 50;
```

For each `failed` resource, check on-chain existence (`stellar contract invoke ... -- exists --id "<id>"`):

- If `true` on-chain: update `onchain_status = 'registered'` in Postgres.
- If `false` on-chain: have the creator re-register via `POST /resources/:id/register/prepare` + `POST /resources/:id/register` (or reset `onchain_status = 'pending'` once RPC is healthy if managed by the server key).

### 3.5 On-Chain Pagination Index Repair (If Needed)

If `count()` disagrees with `list_page` or tag listings are corrupted, follow [`docs/index-repair.md`](index-repair.md) using `repair_index` / `repair_index_chunk` (capped at `50` IDs per chunk) or `repair_tag_index`. Note that index repair requires the contract to be **unpaused** (`require_not_paused`).

---

## Playbook 4: Supabase Storage, Postgres & x402 Facilitator Failover

### 4.1 Diagnose Subsystem Health

Start with the server readiness probe (`server/src/routes/health.ts`):

```bash
curl -i -sS "$SERVER_BASE_URL/health/ready" | jq .
```

Healthy response (`HTTP 200`):

```json
{
  "status": "ok",
  "service": "mindvault",
  "checks": {
    "database": { "status": "ok", "latencyMs": 12 },
    "sorobanRpc": { "status": "ok", "latencyMs": 85 }
  },
  "timestamp": "2026-12-17T20:00:00.000Z"
}
```

Degraded response (`HTTP 503`): inspect which check (`database` or `sorobanRpc`) reports an error.

### 4.2 Postgres Outage & Failover / PITR Restore

1. **Confirm scope:** Check the Supabase Status page and Dashboard (**Database → Health / Logs**). Verify connection pooler saturation on Transaction port `6543`.
2. **Contain writes if needed:** If the database is read-only or requires Point-in-Time Recovery (PITR), pause payments on-chain (`set_payments_paused --paused true`) and place the API server in maintenance mode so buyers are not charged while `payments` rows cannot be persisted.
3. **Fail over or restore:**
   - In Supabase Dashboard (**Database → Backups → Point in Time Recovery**), restore to a clean timestamp (or promote a read replica / standby project).
   - Update `DATABASE_URL` in your deployment secrets to the new pooler URI (`postgresql://postgres.<ref>:<pass>@aws-0-<region>.pooler.supabase.com:6543/postgres`).
4. **Verify schema migrations:**
   ```bash
   pnpm db:migrate
   ```
5. **Restart server & clear in-memory caches:** Restart all Express instances to clear the in-memory catalog cache (`CATALOG_CACHE_TTL_MS`), price cache (`stellarRegistry.ts`, 5-min TTL), and paywall middleware cache (`dynamicPaywall.ts`, 60s TTL).
6. **Reconcile post-restore drift:** Because a PITR snapshot may lag behind finalized Soroban ledgers, run [Playbook 3](#playbook-3-eventlistener-ledger-rewind--reconciliation) (rewind `server/last-processed-ledger.json` to the ledger matching the PITR timestamp and run `cd server && pnpm reconcile`).

### 4.3 Supabase Storage Outage / Bucket Failover

`server/src/storage/supabaseStorage.ts` stores uploaded files in a private bucket (`SUPABASE_STORAGE_BUCKET`, default `resources`) under object keys `<resourceId>/<filename>`.

1. **Symptoms:** `POST /resources` (file uploads) throws `Upload failed: ...` or `GET /resources/:id` (post-payment file delivery) throws `Download failed: ...`.
2. **Immediate containment:** If file downloads are failing after payment settlement, pause the API paywall immediately so buyers are not charged for undeliverable files.
3. **Failover to backup Supabase project / bucket:**
   - Ensure the target bucket (`resources`) exists and has **Public bucket = OFF** (`docs/supabase-setup.md`).
   - Restore object files preserving the exact `<resourceId>/<filename>` paths referenced by `resources.storage_path` in Postgres.
   - Update `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`, and (if changed) `SUPABASE_STORAGE_BUCKET` in deployment secrets, then restart the server.
4. **Verify integrity:** For a sample of restored file resources, verify the downloaded object's SHA-256 matches `resources.content_hash` in Postgres and `content_hash` on-chain (`stellar contract invoke ... -- get --id "<id>"`).

### 4.4 x402 Facilitator Outage (`FACILITATOR_URL`)

1. **Symptoms:** Server logs show `x402_verify` or `x402_settle` errors (`server/src/lib/loggingFacilitator.ts`), or buyers receive `503` timeouts (`REQUEST_TIMEOUT_MS`, default `30000` ms) on `GET /resources/:id` and `POST /verify-content`.
2. **Verify facilitator reachability:**
   ```bash
   curl -i -sS --max-time 10 "${FACILITATOR_URL:-https://www.x402.org/facilitator}/supported"
   ```
3. **Containment:**
   - If the facilitator returns ambiguous errors after signing, call `set_payments_paused --paused true` on `vault-registry` until settlement finality is confirmed.
   - Do **not** blindly retry failed x402 payments without first checking the payer's Stellar transaction history on Horizon/Stellar Expert to prevent double-spend.
4. **Failover:** If a secondary x402 facilitator supporting `ExactStellarScheme` on your `NETWORK` (`stellar:testnet` or `stellar:pubnet`) is available, update `FACILITATOR_URL` in `server/.env` and perform a rolling restart.

---

## Pre-Unpause Verification Gate

**Do not unpause** `vault-registry` or reopen public traffic until **every** check below passes and is recorded by the Incident Commander.

### 1. Contract State Verification (`stellar` CLI)

```bash
# 1. Confirm contract identity, schema version, and network ID
stellar contract invoke --id "$VAULT_REGISTRY_CONTRACT_ID" --network "$STELLAR_NETWORK" -- registry_info

# 2. Confirm expected governance and roles
stellar contract invoke --id "$VAULT_REGISTRY_CONTRACT_ID" --network "$STELLAR_NETWORK" -- admin
stellar contract invoke --id "$VAULT_REGISTRY_CONTRACT_ID" --network "$STELLAR_NETWORK" -- recovery_admin
stellar contract invoke --id "$VAULT_REGISTRY_CONTRACT_ID" --network "$STELLAR_NETWORK" -- \
  list_role_members --role '"Verifier"' --cursor 0 --limit 20
stellar contract invoke --id "$VAULT_REGISTRY_CONTRACT_ID" --network "$STELLAR_NETWORK" -- \
  list_role_members --role '"Settler"' --cursor 0 --limit 20

# 3. Confirm catalog counts are sane
stellar contract invoke --id "$VAULT_REGISTRY_CONTRACT_ID" --network "$STELLAR_NETWORK" -- count
stellar contract invoke --id "$VAULT_REGISTRY_CONTRACT_ID" --network "$STELLAR_NETWORK" -- listed_count
```

Expected `registry_info` output:

```json
{
  "name": "mindvault-vault-registry",
  "network_id": "<64-hex-char SHA-256 of network passphrase>",
  "resource_schema_version": 6,
  "role_capability_version": 1,
  "version": "0.0.0"
}
```

### 2. Server & Database Verification

```bash
# Readiness probe must return HTTP 200 with both database and sorobanRpc "ok"
curl -fsS "$SERVER_BASE_URL/health/ready" | jq .

# Reconciliation must exit 0 (Result: ALL CLEAR)
cd server && pnpm reconcile
```

### 3. `mindvault-mcp` Operator Verification

Run the local install smoke test (read-only, offline fixtures) and then invoke the live read-only diagnostic tools from an MCP client pointed at the recovered deployment:

```bash
# Confirm the packaged MCP binary boots and serves tools cleanly
pnpm --filter @mindvault/mcp build
pnpm --filter @mindvault/mcp smoke:install
```

Expected output:

```text
✓ install smoke passed — 7 checks against dist/index.js
```

Then run the following read-only `mindvault-mcp` tools against the target deployment (safe to run with `MINDVAULT_READ_ONLY=1`):

| MCP Tool Call                  | What It Verifies                                                                                                                          | Expected Result                                                     |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `mindvault_verify_install`     | Node >= 20, valid `STELLAR_NETWORK`, `MINDVAULT_URL`, `VAULT_REGISTRY_CONTRACT_ID`, no plaintext secret env vars                          | `✓ MindVault MCP install OK.`                                       |
| `mindvault_network_profile`    | Resolved `STELLAR_NETWORK`, `NETWORK`, `SOROBAN_RPC_URL`, `HORIZON_URL`, `USDC_CONTRACT_ID`, and overrides                                | All endpoints match target network with zero cross-network mismatch |
| `mindvault_contract_preflight` | Contract ID format, `registry_info.name === "mindvault-vault-registry"`, matching `network_id`, supported `resource_schema_version` (`6`) | `"status": "ready"`, `"ready": true`, `"issues": []`                |
| `mindvault_check_bindings`     | Installed `@mindvault/registry-client` bindings match deployed contract spec                                                              | `"status": "match"`                                                 |
| `mindvault_registry_health`    | Live reachability of MindVault API, Horizon, and Soroban RPC                                                                              | All three upstreams reachable and healthy                           |
| `mindvault_check_consistency`  | Sampled DB catalog entries agree with on-chain `vault-registry` price/owner/listing                                                       | Zero discrepancies reported                                         |
| `mindvault_wallet_balances`    | XLM and USDC balances of configured agent profiles and `PLATFORM_WALLET_ADDRESS`                                                          | Positive XLM reserve + expected USDC balances                       |

### 4. Execute Unpause & Post-Unpause Canary

Once all gates pass, lift pauses in order (scoped payment pause last if payments were the incident root cause):

```bash
# Clear global pause (if active)
stellar contract invoke \
  --id "$VAULT_REGISTRY_CONTRACT_ID" \
  --source "$ADMIN_IDENTITY" \
  --network "$STELLAR_NETWORK" \
  -- \
  set_paused \
  --admin "$ADMIN_ADDRESS" \
  --paused false

# Clear payment-scope pause (if active)
stellar contract invoke \
  --id "$VAULT_REGISTRY_CONTRACT_ID" \
  --source "$ADMIN_IDENTITY" \
  --network "$STELLAR_NETWORK" \
  -- \
  set_payments_paused \
  --admin "$ADMIN_ADDRESS" \
  --paused false

# Verify both flags are false
stellar contract invoke --id "$VAULT_REGISTRY_CONTRACT_ID" --network "$STELLAR_NETWORK" -- is_paused
stellar contract invoke --id "$VAULT_REGISTRY_CONTRACT_ID" --network "$STELLAR_NETWORK" -- is_payments_paused
```

Expected output:

```text
false
false
```

Perform a low-value canary verification (a read via `GET /resources`, a `mindvault_preview`, and a small test purchase on a canary resource) and monitor error rates and `GET /metrics` (if `METRICS_TOKEN` is configured) for at least 30 minutes.

---

## Post-Incident Checklist

Complete within **48 hours** for SEV-1/SEV-2 incidents (and within 5 business days for SEV-3):

- [ ] **Preserve evidence:** Archive server Pino logs, OpenTelemetry traces, `server/last-processed-ledger.json` backups, and Soroban transaction hashes (`stellar.expert` links). For MCP incidents, export a redacted diagnostic archive via `mindvault_debug_bundle` / `mindvault_support_bundle` and preserve `MINDVAULT_AUDIT_LOG_FILE`.
- [ ] **Verify secret hygiene:** Confirm all rotated secrets are revoked at their issuers (OpenRouter, Supabase, Redis, Stellar accounts emptied) and none leaked into logs, git history, or bug reports.
- [ ] **Re-run reconciliation:** Run `cd server && pnpm reconcile -- --json` 24 hours post-recovery to confirm no delayed drift occurred.
- [ ] **Write blameless postmortem:** Document detection time (TTD), containment time (TTC), recovery time (TTR), root cause, contributing factors, and what went well.
- [ ] **Track corrective actions:** File GitHub issues with owners and due dates for code fixes, alert thresholds, or guardrail updates (e.g. `MINDVAULT_CONFIRM_PAID_OPERATIONS`, `MINDVAULT_MAX_AUTO_PAY_USDC`, rate limits).
- [ ] **Update this runbook:** Fold any new CLI commands, edge cases, or verification steps discovered during the incident back into `docs/incident-response-runbook.md`.

---

## Related Documentation

- [`deployment-runbook.md`](deployment-runbook.md) — Full testnet/mainnet deployment sequence
- [`mainnet-deployment-checklist.md`](mainnet-deployment-checklist.md) — Pre-launch mainnet safety checklist
- [`reconciliation.md`](reconciliation.md) — DB vs on-chain reconciliation guide
- [`index-repair.md`](index-repair.md) — On-chain pagination index repair (`repair_index` / `repair_index_chunk`)
- [`admin-recovery-target-rules.md`](admin-recovery-target-rules.md) — `recover_admin` & dual-key bootstrap rules
- [`admin-nomination-cancel.md`](admin-nomination-cancel.md) — Cancelling a pending admin nomination
- [`contract-role-rotation-events.md`](contract-role-rotation-events.md) — On-chain role rotation event schemas
- [`supabase-setup.md`](supabase-setup.md) — Supabase Postgres and Storage setup
- [`x402-payment-troubleshooting.md`](x402-payment-troubleshooting.md) — Diagnosing x402 payment failures
- [`environment-variables.md`](environment-variables.md) — Unified environment variable & redaction matrix
