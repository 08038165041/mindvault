import "dotenv/config";
import { z } from "zod/v4";
import {
  applyNetworkEnvDefaults,
  resolveStellarNetwork,
  validateNetworkConfig,
} from "@mindvault/registry-client";
import { rootLogger } from "./lib/logger.js";
import { parseAllowedOrigins, validateAllowedOrigins } from "./lib/corsConfig.js";

const envWithDefaults = applyNetworkEnvDefaults(process.env);

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  PORT: z.coerce.number().default(4021),
  BASE_URL: z.string().default("http://localhost:4021"),
  WEB_APP_URL: z.string().url().default("http://localhost:5173"),
  ALLOWED_ORIGINS: z.string().optional(),

  // Stellar / x402 — STELLAR_NETWORK selects preset defaults; individual vars may override.
  STELLAR_NETWORK: z.enum(["testnet", "mainnet"]).default("testnet"),
  NETWORK: z.string().min(1),
  FACILITATOR_URL: z.string().default("https://www.x402.org/facilitator"),
  PAY_TO: z.string().min(1, "PAY_TO (platform wallet address) is required"),
  AGENT_SECRET_KEY: z.string().min(1, "AGENT_SECRET_KEY (platform agent secret) is required"),
  USDC_CONTRACT_ID: z.string().min(1),

  // Soroban / vault-registry
  SOROBAN_RPC_URL: z.string().url("SOROBAN_RPC_URL must be a valid URL"),
  VAULT_REGISTRY_CONTRACT_ID: z.string().min(1, "VAULT_REGISTRY_CONTRACT_ID is required"),

  // OpenRouter
  OPENROUTER_API_KEY: z.string().min(1, "OPENROUTER_API_KEY is required"),
  OPENROUTER_MODEL: z.string().default("anthropic/claude-sonnet-4"),

  // Supabase
  DATABASE_URL: z.string().min(1, "DATABASE_URL (Supabase Postgres connection string) is required"),
  SUPABASE_URL: z.string().url("SUPABASE_URL must be a valid URL"),
  SUPABASE_SERVICE_KEY: z.string().min(1, "SUPABASE_SERVICE_KEY is required"),
  SUPABASE_STORAGE_BUCKET: z.string().default("resources"),

  // Limits
  MAX_FILE_SIZE_MB: z.coerce.number().default(50),
  // Explicit JSON body limit for express.json() (e.g. "1mb", "512kb").
  MAX_JSON_BODY_SIZE: z.string().default("1mb"),
  // Comma-separated allowlist of accepted upload content types (#87).
  ALLOWED_UPLOAD_MIME_TYPES: z
    .string()
    .default(
      "application/pdf,image/png,image/jpeg,image/gif,image/webp,text/plain,text/markdown,application/json,application/zip,video/mp4,audio/mpeg",
    ),

  // Soroban registry
  REGISTRY_CONTRACT_ID: z.string().min(1, "REGISTRY_CONTRACT_ID is required"),
  REGISTRY_SECRET_KEY: z
    .string()
    .min(1, "REGISTRY_SECRET_KEY (deployer / owner secret) is required"),

  // Metrics endpoint protection — when METRICS_TOKEN is set, requests to /metrics
  // must supply it via Bearer auth or ?token= (or come from METRICS_ALLOWED_CIDRS).
  METRICS_TOKEN: z.string().optional(),
  // Optional comma-separated list of CIDRs permitted to scrape /metrics without a token
  // (e.g. "127.0.0.1/32,10.0.0.0/8,::1/128").
  METRICS_ALLOWED_CIDRS: z.string().optional(),

  // Admin endpoint token — if set, requests to /admin/* must supply it via
  // Authorization: Bearer <token> or X-Admin-Token. If unset, admin endpoints
  // are disabled.
  ADMIN_TOKEN: z.string().optional(),

  // Scheduled on-chain receipt reconciliation job (#365). Set to 0 to disable.
  RECONCILIATION_INTERVAL_MS: z.coerce.number().int().min(0).default(900_000),
  RECONCILIATION_WINDOW_HOURS: z.coerce.number().positive().default(24),
  RECONCILIATION_RPC_CONCURRENCY: z.coerce.number().int().min(1).max(20).default(5),

  // Startup schema-drift check (#366). When true, fail fast on startup if
  // required Postgres migrations or schema objects are missing.
  FAIL_ON_SCHEMA_DRIFT: z.coerce.boolean().default(false),

  // Sentry error tracking — when DSN is set, unhandled errors are reported.
  SENTRY_DSN: z.string().url().optional(),

  // Verification
  VERIFICATION_PRICE: z.string().default("0.10"),
  // OpenRouter token pricing (USD per 1M tokens) used to estimate the cost of
  // each verification (#283). Defaults track anthropic/claude-sonnet-4 list
  // pricing; override per model if you change OPENROUTER_MODEL.
  VERIFICATION_PROMPT_COST_PER_1M: z.coerce.number().nonnegative().default(3),
  VERIFICATION_COMPLETION_COST_PER_1M: z.coerce.number().nonnegative().default(15),
  // OpenRouter resilience controls (#357): per-request AbortController timeout,
  // bounded transient-error retries with jitter, and circuit breaker thresholds.
  VERIFICATION_TIMEOUT_MS: z.coerce.number().int().min(100).default(15_000),
  VERIFICATION_MAX_RETRIES: z.coerce.number().int().min(0).max(5).default(2),
  VERIFICATION_RETRY_BASE_MS: z.coerce.number().int().min(10).default(250),
  VERIFICATION_CIRCUIT_FAILURE_THRESHOLD: z.coerce.number().int().min(1).default(5),
  VERIFICATION_CIRCUIT_RESET_MS: z.coerce.number().int().min(1_000).default(30_000),

  // Resumable paid downloads (#356): HMAC-signed short-lived access tokens.
  DOWNLOAD_TOKEN_SECRET: z.string().min(16).optional(),
  DOWNLOAD_TOKEN_TTL_SECONDS: z.coerce.number().int().min(10).max(86_400).default(900),

  // Rate limiting (verify-content + publish)
  RATE_LIMIT_VERIFY_IP_MAX: z.coerce.number().default(10),
  RATE_LIMIT_VERIFY_IP_WINDOW_MS: z.coerce.number().default(60_000),
  RATE_LIMIT_VERIFY_WALLET_MAX: z.coerce.number().default(5),
  RATE_LIMIT_VERIFY_WALLET_WINDOW_MS: z.coerce.number().default(3_600_000),
  RATE_LIMIT_PUBLISH_IP_MAX: z.coerce.number().default(20),
  RATE_LIMIT_PUBLISH_IP_WINDOW_MS: z.coerce.number().default(60_000),
  RATE_LIMIT_PUBLISH_WALLET_MAX: z.coerce.number().default(10),
  RATE_LIMIT_PUBLISH_WALLET_WINDOW_MS: z.coerce.number().default(3_600_000),

  // Optional Redis URL for a shared sliding-window rate-limit store (multi-instance).
  REDIS_URL: z.string().url().optional(),

  // Optional HMAC-SHA256 request signatures for publisher mutations (off by default).
  REQUIRE_REQUEST_SIGNATURE: z.coerce.boolean().default(false),
  // Max clock skew for X-Timestamp when signatures are required (default 5 minutes).
  SIGNATURE_MAX_SKEW_MS: z.coerce.number().default(300_000),

  // Per-request timeout — slow upstreams (RPC, facilitator) return 503 instead
  // of hanging the connection.
  REQUEST_TIMEOUT_MS: z.coerce.number().default(30_000),
  // Max time to drain in-flight requests and workers on SIGTERM/SIGINT before forcing exit.
  GRACEFUL_SHUTDOWN_TIMEOUT_MS: z.coerce.number().default(10_000),
  // Alias for GRACEFUL_SHUTDOWN_TIMEOUT_MS; takes precedence when explicitly set.
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().positive().optional(),
  // Webhook delivery engine tuning.
  WEBHOOK_MAX_CONCURRENCY: z.coerce.number().int().min(1).default(5),
  WEBHOOK_TIMEOUT_MS: z.coerce.number().int().min(500).default(10_000),
  WEBHOOK_MAX_ATTEMPTS: z.coerce.number().int().min(1).default(5),
  WEBHOOK_BASE_BACKOFF_MS: z.coerce.number().int().min(100).default(1_000),
  // How long a publish Idempotency-Key is remembered so retries return the
  // original result instead of creating a duplicate (default 24h).
  IDEMPOTENCY_TTL_MS: z.coerce.number().default(86_400_000),
  // Short-lived cache for catalog/preview reads to cut DB load. Kept low so
  // newly published/delisted resources surface quickly.
  CATALOG_CACHE_TTL_MS: z.coerce.number().default(10_000),
  // Max distinct filter/sort/pagination combinations cached for the catalog
  // (#316). Bounds key cardinality; oldest entries are evicted (FIFO).
  CATALOG_CACHE_MAX_KEYS: z.coerce.number().int().min(1).default(200),
});

const parsed = envSchema.safeParse(envWithDefaults);

if (!parsed.success) {
  rootLogger.error(
    { event: "config_invalid", issues: parsed.error.format() },
    "invalid environment variables",
  );
  process.exit(1);
}

const stellarNetwork = resolveStellarNetwork(parsed.data.STELLAR_NETWORK);
const networkIssues = validateNetworkConfig({
  stellarNetwork,
  x402Network: parsed.data.NETWORK,
  sorobanRpcUrl: parsed.data.SOROBAN_RPC_URL,
  usdcSacContractId: parsed.data.USDC_CONTRACT_ID,
  registryContractId: parsed.data.VAULT_REGISTRY_CONTRACT_ID,
});

if (networkIssues.length > 0) {
  rootLogger.error(
    { event: "config_network_mismatch", issues: networkIssues },
    "inconsistent Stellar network configuration",
  );
  for (const issue of networkIssues) {
    rootLogger.error({ field: issue.field }, issue.message);
  }
  process.exit(1);
}

try {
  validateAllowedOrigins(
    parseAllowedOrigins(parsed.data.ALLOWED_ORIGINS, parsed.data.WEB_APP_URL),
    {
      isProduction: parsed.data.NODE_ENV === "production",
      credentials: true,
    },
  );
} catch (err) {
  rootLogger.error(
    {
      event: "config_cors_invalid",
      error: err instanceof Error ? err.message : String(err),
    },
    "invalid CORS configuration",
  );
  process.exit(1);
}

export const config = parsed.data;
