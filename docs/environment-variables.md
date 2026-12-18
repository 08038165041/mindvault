# Unified Environment Variable Matrix

Authoritative reference for every environment variable across **Server** (`server/src/config.ts`), **Web** (`web/.env.example`, `web/src/`), **MCP** (`mcp/src/config.ts`, `mcp/src/envReference.ts`), and **Contract / CI Deployments**.

> [!TIP]
> Run `pnpm docs:env` (or `node scripts/check-env-docs.mjs`) to verify that every Zod config variable in `server/src/config.ts`, every config variable in `mcp/src/config.ts`, and every variable in `web/.env.example` stays documented here.

- Server quick-start & copy-paste mainnet overrides: [`server-env.md`](server-env.md)
- Complete auto-generated MCP variable inventory (48 knobs): [`mcp-env-variables.md`](mcp-env-variables.md)
- Incident secret rotation & failover procedures: [`incident-response-runbook.md`](incident-response-runbook.md)

---

## Sensitivity Legend

| Classification           | Handling Requirement                                                                                                                                                                                 |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Secret (Redact)**      | Grants fund movement, DB/storage admin access, billed API access, or privileged endpoints. Never commit to git, never expose in `VITE_*` browser bundles, and always redact in logs/support bundles. |
| **Internal / Sensitive** | Infrastructure DSNs or collector endpoints (`SENTRY_DSN`, `OTEL_EXPORTER_OTLP_ENDPOINT`). Keep out of public bug reports.                                                                            |
| **Public Config**        | Public URLs, network IDs, contract IDs, public `G...` addresses, and numeric limits. Safe in logs and client config.                                                                                 |

---

## Server

Validated at startup via Zod in `server/src/config.ts` (after `applyNetworkEnvDefaults` fills network presets from `STELLAR_NETWORK`). Missing or cross-network-mismatched variables cause an immediate `process.exit(1)`.

Copy `server/.env.example` to `server/.env` before running locally.

### Core HTTP & CORS

| Variable          | Required | Default                 | Sensitivity   | Testnet vs Mainnet & Notes                                                                                               |
| ----------------- | -------- | ----------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `NODE_ENV`        | no       | `development`           | Public Config | `development`, `production`, or `test`. In `production`, CORS restricts origins to `ALLOWED_ORIGINS` / `WEB_APP_URL`.    |
| `PORT`            | no       | `4021`                  | Public Config | TCP port the Express server listens on.                                                                                  |
| `BASE_URL`        | no       | `http://localhost:4021` | Public Config | Public origin of the API server; used to construct `accessUrl` in catalog responses. Set to `https://...` in production. |
| `WEB_APP_URL`     | no       | `http://localhost:5173` | Public Config | Public origin of the web frontend (CORS fallback and redirects).                                                         |
| `ALLOWED_ORIGINS` | no       | unset (`WEB_APP_URL`)   | Public Config | Comma-separated browser origins allowed by CORS in production.                                                           |

### Stellar, x402 & `vault-registry`

| Variable                     | Required | Default                            | Sensitivity         | Testnet vs Mainnet & Notes                                                                                                                                      |
| ---------------------------- | -------- | ---------------------------------- | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `STELLAR_NETWORK`            | no       | `testnet`                          | Public Config       | `testnet` or `mainnet`. Drives `applyNetworkEnvDefaults` for `NETWORK`, `SOROBAN_RPC_URL`, and `USDC_CONTRACT_ID`.                                              |
| `NETWORK`                    | no       | from `STELLAR_NETWORK`             | Public Config       | x402 network ID: `stellar:testnet` (testnet) or `stellar:pubnet` (mainnet; `stellar:mainnet` accepted as alias).                                                |
| `FACILITATOR_URL`            | no       | `https://www.x402.org/facilitator` | Public Config       | x402 facilitator URL for `/verify` and `/settle`.                                                                                                               |
| `PAY_TO`                     | **yes**  | —                                  | Public Config       | Platform Stellar `G...` address receiving `POST /verify-content` fees. Must hold a USDC trustline on target network.                                            |
| `AGENT_SECRET_KEY`           | **yes**  | —                                  | **Secret (Redact)** | Platform agent `S...` key used by verification/agent utilities and `setup-usdc`. Never commit.                                                                  |
| `USDC_CONTRACT_ID`           | no       | from `STELLAR_NETWORK`             | Public Config       | Soroban USDC SAC: `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` (testnet) or `CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75` (mainnet). |
| `SOROBAN_RPC_URL`            | no       | from `STELLAR_NETWORK`             | Public Config       | `https://soroban-testnet.stellar.org` (testnet) or `https://soroban.stellar.org` (mainnet). Must match `STELLAR_NETWORK`.                                       |
| `VAULT_REGISTRY_CONTRACT_ID` | **yes**  | —                                  | Public Config       | Deployed `vault-registry` contract ID (`CDQKUIADLO5S5WEHEUTTXX2M45WAHVRU2PBEBD6ZGDKMOP5A72FJ3OD4` on testnet; deploy explicitly for mainnet).                   |
| `REGISTRY_CONTRACT_ID`       | **yes**  | —                                  | Public Config       | Contract ID read by `registryClient.ts` and `eventListener.ts`. Keep identical to `VAULT_REGISTRY_CONTRACT_ID`.                                                 |
| `REGISTRY_SECRET_KEY`        | **yes**  | —                                  | **Secret (Redact)** | Registry owner/deployer `S...` key for legacy register fallback, `delistOnChain`, and `retryPendingWorker`. Never commit.                                       |

### AI Verification (OpenRouter)

| Variable                              | Required | Default                     | Sensitivity         | Testnet vs Mainnet & Notes                                       |
| ------------------------------------- | -------- | --------------------------- | ------------------- | ---------------------------------------------------------------- |
| `OPENROUTER_API_KEY`                  | **yes**  | —                           | **Secret (Redact)** | OpenRouter API key for AI originality verification.              |
| `OPENROUTER_MODEL`                    | no       | `anthropic/claude-sonnet-4` | Public Config       | OpenRouter model slug passed by `verificationService.ts`.        |
| `VERIFICATION_PRICE`                  | no       | `0.10`                      | Public Config       | USDC fee charged per `POST /verify-content` request.             |
| `VERIFICATION_PROMPT_COST_PER_1M`     | no       | `3`                         | Public Config       | USD per 1M prompt tokens used to estimate verification cost.     |
| `VERIFICATION_COMPLETION_COST_PER_1M` | no       | `15`                        | Public Config       | USD per 1M completion tokens used to estimate verification cost. |

### Supabase Postgres & Storage

| Variable                  | Required | Default     | Sensitivity         | Testnet vs Mainnet & Notes                                                                                            |
| ------------------------- | -------- | ----------- | ------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`            | **yes**  | —           | **Secret (Redact)** | Supabase Postgres pooler URI (`postgresql://postgres.<ref>:<pass>@aws-0-<region>.pooler.supabase.com:6543/postgres`). |
| `SUPABASE_URL`            | **yes**  | —           | Public Config       | Supabase project URL (`https://<project-ref>.supabase.co`).                                                           |
| `SUPABASE_SERVICE_KEY`    | **yes**  | —           | **Secret (Redact)** | Supabase service-role JWT with full Storage/DB bypass privileges. Never expose to clients.                            |
| `SUPABASE_STORAGE_BUCKET` | no       | `resources` | Public Config       | Private Supabase Storage bucket for uploaded files (`Public bucket = OFF`).                                           |

### Limits, Security, Rate Limiting & Resilience

| Variable                              | Required | Default                                                                                                                                    | Sensitivity         | Testnet vs Mainnet & Notes                                                                                           |
| ------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `MAX_FILE_SIZE_MB`                    | no       | `50`                                                                                                                                       | Public Config       | Max upload size in MB enforced by Multer.                                                                            |
| `MAX_JSON_BODY_SIZE`                  | no       | `1mb`                                                                                                                                      | Public Config       | Express JSON body parser limit (e.g. `1mb`, `512kb`).                                                                |
| `ALLOWED_UPLOAD_MIME_TYPES`           | no       | `application/pdf,image/png,image/jpeg,image/gif,image/webp,text/plain,text/markdown,application/json,application/zip,video/mp4,audio/mpeg` | Public Config       | Comma-separated upload MIME allowlist.                                                                               |
| `REDIS_URL`                           | no       | unset (in-memory)                                                                                                                          | **Secret (Redact)** | Optional Redis connection URL for shared sliding-window rate limits across instances. Redact credentials if present. |
| `RATE_LIMIT_VERIFY_IP_MAX`            | no       | `10`                                                                                                                                       | Public Config       | Max `POST /verify-content` calls per IP per window.                                                                  |
| `RATE_LIMIT_VERIFY_IP_WINDOW_MS`      | no       | `60000`                                                                                                                                    | Public Config       | Window (ms) for verify IP rate limiter.                                                                              |
| `RATE_LIMIT_VERIFY_WALLET_MAX`        | no       | `5`                                                                                                                                        | Public Config       | Max `POST /verify-content` calls per payer wallet per window.                                                        |
| `RATE_LIMIT_VERIFY_WALLET_WINDOW_MS`  | no       | `3600000`                                                                                                                                  | Public Config       | Window (ms) for verify wallet rate limiter.                                                                          |
| `RATE_LIMIT_PUBLISH_IP_MAX`           | no       | `20`                                                                                                                                       | Public Config       | Max publish calls per IP per window.                                                                                 |
| `RATE_LIMIT_PUBLISH_IP_WINDOW_MS`     | no       | `60000`                                                                                                                                    | Public Config       | Window (ms) for publish IP rate limiter.                                                                             |
| `RATE_LIMIT_PUBLISH_WALLET_MAX`       | no       | `10`                                                                                                                                       | Public Config       | Max publish calls per publisher wallet per window.                                                                   |
| `RATE_LIMIT_PUBLISH_WALLET_WINDOW_MS` | no       | `3600000`                                                                                                                                  | Public Config       | Window (ms) for publish wallet rate limiter.                                                                         |
| `REQUIRE_REQUEST_SIGNATURE`           | no       | `false`                                                                                                                                    | Public Config       | Require HMAC-SHA256 `X-Signature` / `X-Timestamp` headers on publisher mutations (`docs/request-signature.md`).      |
| `SIGNATURE_MAX_SKEW_MS`               | no       | `300000`                                                                                                                                   | Public Config       | Maximum clock skew (ms) accepted on `X-Timestamp` (default 5 min).                                                   |
| `REQUEST_TIMEOUT_MS`                  | no       | `30000`                                                                                                                                    | Public Config       | Per-request timeout (ms); returns `503` if upstreams hang.                                                           |
| `GRACEFUL_SHUTDOWN_TIMEOUT_MS`        | no       | `10000`                                                                                                                                    | Public Config       | Max drain time (ms) on `SIGTERM` / `SIGINT` before forced exit.                                                      |
| `IDEMPOTENCY_TTL_MS`                  | no       | `86400000`                                                                                                                                 | Public Config       | Publish `Idempotency-Key` retention window (default 24h).                                                            |
| `CATALOG_CACHE_TTL_MS`                | no       | `10000`                                                                                                                                    | Public Config       | Short-lived in-memory cache TTL (ms) for catalog/preview reads.                                                      |
| `CATALOG_CACHE_MAX_KEYS`              | no       | `200`                                                                                                                                      | Public Config       | Max distinct filter/sort/pagination cache keys (FIFO eviction).                                                      |

### Server Observability (Optional Runtime & Zod)

| Variable                      | Required | Default            | Sensitivity          | Testnet vs Mainnet & Notes                                                                       |
| ----------------------------- | -------- | ------------------ | -------------------- | ------------------------------------------------------------------------------------------------ |
| `METRICS_TOKEN`               | no       | unset (disabled)   | **Secret (Redact)**  | Bearer or `?token=` secret gating `GET /metrics`. Keep unset or protected in production.         |
| `SENTRY_DSN`                  | no       | unset (disabled)   | Internal / Sensitive | Sentry DSN for server exception reporting (`server/src/lib/sentry.ts`).                          |
| `LOG_LEVEL`                   | no       | `info`             | Public Config        | Pino log level (`server/src/lib/logger.ts`: `trace`, `debug`, `info`, `warn`, `error`, `fatal`). |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | no       | unset (disabled)   | Internal / Sensitive | OpenTelemetry OTLP/HTTP trace exporter URL (`server/src/tracing.ts`). Zero overhead when unset.  |
| `OTEL_SERVICE_NAME`           | no       | `mindvault-server` | Public Config        | OpenTelemetry service name attribute (`server/src/tracing.ts`).                                  |

> [!NOTE]
> `server/scripts/e2e-test.ts` also accepts optional `E2E_BASE_URL`, `E2E_NETWORK`, `E2E_SOROBAN_RPC_URL`, `E2E_REGISTRY_CONTRACT_ID`, `E2E_SECRET_KEY`, `E2E_PUBLIC_KEY`, `E2E_SKIP_ONCHAIN`, and `E2E_SKIP_PAYWALL` overrides for local/CI end-to-end verification only.

---

## Web (`web/`)

Vite inlines every `VITE_*` variable into static browser assets at build time (`web/dist/`). **Never place secret keys in `web/.env`.**

| Variable               | Required | Default                                                       | Sensitivity         | Testnet vs Mainnet & Notes                                                                                                                    |
| ---------------------- | -------- | ------------------------------------------------------------- | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `VITE_API_URL`         | no       | `""` (same origin); `http://localhost:4021` in `.env.example` | Public Config       | Public URL of the MindVault Express API (`web/src/api/*`, `PurchasesDashboard.tsx`).                                                          |
| `VITE_STELLAR_NETWORK` | no       | `testnet`                                                     | Public Config       | `testnet`, `mainnet`, `pubnet`, or `public`. Controls Stellar Explorer links (`stellarExplorer.ts`) and x402 browser payments (`x402Buy.ts`). |
| `VITE_SENTRY_DSN`      | no       | unset (disabled)                                              | Public Config       | Browser Sentry DSN (`web/src/lib/sentry.ts`).                                                                                                 |
| `VITE_API_KEY`         | no       | `""`                                                          | **Secret (Redact)** | Optional dev/local publisher API key convenience (`web/src/App.tsx`). Leave unset in public production builds.                                |

---

## MCP (`mcp/`)

Core configuration is resolved in `mcp/src/config.ts`, and all **48** MCP runtime, guardrail, timeout, retry, cache, and audit variables are cataloged in [`docs/mcp-env-variables.md`](mcp-env-variables.md) (generated from `mcp/src/envReference.ts`).

### Core `mcp/src/config.ts` & Secret/Guardrail Highlights

| Variable                                           | Required                         | Default                                                                        | Sensitivity          | Testnet vs Mainnet & Notes                                                                                                               |
| -------------------------------------------------- | -------------------------------- | ------------------------------------------------------------------------------ | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `STELLAR_NETWORK`                                  | no                               | `testnet`                                                                      | Public Config        | `testnet`, `mainnet`, `pubnet`, or `public`. Selects network preset.                                                                     |
| `NETWORK`                                          | no                               | preset (`stellar:testnet` / `stellar:pubnet`)                                  | Public Config        | x402 payment network identifier.                                                                                                         |
| `MINDVAULT_URL`                                    | no                               | `https://mindvault-hyr3.onrender.com`                                          | Public Config        | MindVault API base URL for catalog, publish, and buy tools.                                                                              |
| `VAULT_REGISTRY_CONTRACT_ID`                       | no (testnet) / **yes** (mainnet) | preset default on testnet; empty on mainnet                                    | Public Config        | `vault-registry` contract ID (`CDQKUIADLO5S5WEHEUTTXX2M45WAHVRU2PBEBD6ZGDKMOP5A72FJ3OD4` on testnet; must be set explicitly on mainnet). |
| `SPONSORED_ACCOUNT_URL`                            | no                               | `https://stellar-sponsored-agent-account.onrender.com`                         | Public Config        | Sponsored-account service for `mindvault_setup_wallet`.                                                                                  |
| `HORIZON_URL`                                      | no                               | preset (`https://horizon-testnet.stellar.org` / `https://horizon.stellar.org`) | Public Config        | Horizon endpoint for balance/account lookups.                                                                                            |
| `SOROBAN_RPC_URL`                                  | no                               | preset (`https://soroban-testnet.stellar.org` / `https://soroban.stellar.org`) | Public Config        | Primary Soroban RPC endpoint (`MINDVAULT_SOROBAN_RPC_URLS` provides failover list).                                                      |
| `PLATFORM_WALLET_ADDRESS`                          | no                               | unset                                                                          | Public Config        | Platform operator `G...` wallet inspected by `mindvault_wallet_balances`.                                                                |
| `USDC_CONTRACT_ID`                                 | no                               | preset USDC SAC                                                                | Public Config        | Soroban USDC SAC override (non-preset override emits startup warning).                                                                   |
| `MINDVAULT_AGENT_SECRET`                           | no                               | unset (uses `~/.mindvault/state.json`)                                         | **Secret (Redact)**  | Fallback `S...` key. Prefer `mindvault_setup_wallet` profiles; `mindvault_verify_install` flags secret-named env vars.                   |
| `MINDVAULT_ALLOW_MAINNET`                          | no                               | unset (`per-call-confirm`)                                                     | Public Config        | Set `1`/`true`/`yes` to allow mainnet mutations without `confirmMainnet: true` (fail-safe parser).                                       |
| `MINDVAULT_READ_ONLY`                              | no                               | unset (full surface)                                                           | Public Config        | Set `1`/`true`/`yes`/`on` to restrict MCP to `readOnlyHint: true` tools only.                                                            |
| `MINDVAULT_CONFIRM_PAID_OPERATIONS`                | no                               | `off`                                                                          | Public Config        | `off`, `usdc`, or `all`. Requires `confirmPaid: true` on spend/mutation calls.                                                           |
| `MINDVAULT_MAX_AUTO_PAY_USDC`                      | no                               | `10`                                                                           | Public Config        | Max automatic x402 payment in USDC (`mindvault_buy`).                                                                                    |
| `MINDVAULT_AUDIT_LOG` / `MINDVAULT_AUDIT_LOG_FILE` | no                               | unset                                                                          | Internal / Sensitive | Set `MINDVAULT_AUDIT_LOG=1` (and optional JSONL path) for tool audit trails.                                                             |

See [`docs/mcp-env-variables.md`](mcp-env-variables.md) for all remaining MCP timeout, retry, failover, cache, preview, and logging variables (`MINDVAULT_HTTP_TIMEOUT_MS`, `MINDVAULT_RETRY_ATTEMPTS`, `MCP_LOG_LEVEL`, etc.).

---

## Contract & CI/CD Deployments

| Variable                     | Scope                                          | Required               | Default            | Sensitivity         | Purpose                                                                     |
| ---------------------------- | ---------------------------------------------- | ---------------------- | ------------------ | ------------------- | --------------------------------------------------------------------------- |
| `STELLAR_NETWORK`            | `scripts/generate-bindings.mjs`                | no                     | `testnet`          | Public Config       | Network passed to `stellar contract bindings typescript`.                   |
| `VAULT_REGISTRY_CONTRACT_ID` | `scripts/generate-bindings.mjs`, `stellar` CLI | yes (for bindings/ops) | testnet deployment | Public Config       | Target contract ID for bindings regeneration and `stellar contract invoke`. |
| `SERVER_DEPLOY_HOOK`         | `.github/workflows/deploy.yml`                 | yes (CD)               | —                  | **Secret (Redact)** | Webhook URL triggering server deployment.                                   |
| `WEB_DEPLOY_HOOK`            | `.github/workflows/deploy.yml`                 | yes (CD)               | —                  | **Secret (Redact)** | Webhook URL triggering static frontend deployment.                          |
| `SERVER_URL`                 | `.github/workflows/deploy.yml`                 | yes (CD)               | —                  | Public Config       | Public API URL probed by post-deploy `/health` smoke check.                 |
| `WEB_URL`                    | `.github/workflows/deploy.yml`                 | no                     | —                  | Public Config       | Optional public web URL for post-deploy smoke check.                        |

---

## Testnet vs Mainnet Preset Summary

| Setting                                    | Testnet                                                    | Mainnet                                                    |
| ------------------------------------------ | ---------------------------------------------------------- | ---------------------------------------------------------- |
| `STELLAR_NETWORK` / `VITE_STELLAR_NETWORK` | `testnet`                                                  | `mainnet`                                                  |
| `NETWORK` (x402)                           | `stellar:testnet`                                          | `stellar:pubnet`                                           |
| `SOROBAN_RPC_URL`                          | `https://soroban-testnet.stellar.org`                      | `https://soroban.stellar.org`                              |
| `HORIZON_URL`                              | `https://horizon-testnet.stellar.org`                      | `https://horizon.stellar.org`                              |
| `USDC_CONTRACT_ID`                         | `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` | `CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75` |
| `VAULT_REGISTRY_CONTRACT_ID`               | `CDQKUIADLO5S5WEHEUTTXX2M45WAHVRU2PBEBD6ZGDKMOP5A72FJ3OD4` | _Required explicit mainnet contract ID_                    |

Startup validation in `packages/registry-client/src/validateNetwork.ts` (enforced by `server/src/config.ts` and `mcp/src/diagnostics.ts`) rejects cross-network mismatches (e.g. `STELLAR_NETWORK=testnet` paired with `https://soroban.stellar.org` or `stellar:pubnet`).

---

## Diagnosing Missing or Invalid Variables

If `server` fails at startup, Zod prints each invalid field before exiting (`process.exit(1)`):

```text
invalid environment variables: {
  PAY_TO: { _errors: ["PAY_TO (platform wallet address) is required"] }
}
```

If `validateNetworkConfig` finds a cross-network mismatch, `config_network_mismatch` is logged and startup aborts. For MCP startup diagnostics, run `mindvault_verify_install` and `mindvault_network_profile`.
