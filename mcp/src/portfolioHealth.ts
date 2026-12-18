/**
 * Multi-wallet batch balance and XLM reserve runway monitor (#434).
 *
 * Inspects every configured local profile from `mcp/src/profiles.ts` with
 * bounded concurrency and per-profile error isolation, computing:
 *
 *   - On-chain account existence on Horizon
 *   - Exact Stellar minimum reserve: `(2 + subentry_count) * base_reserve`
 *   - Spendable XLM runway above reserve: `max(0, balance - minimum_reserve)`
 *   - USDC trustline presence and balance against configurable thresholds
 *   - Actionable remediation hints (Friendbot on testnet, reserve top-up,
 *     USDC trustline creation)
 *
 * All reserve arithmetic uses integer stroops (`1 XLM = 10_000_000 stroops`)
 * to prevent floating-point drift.
 */

import type { WalletProfile } from "./profiles.js";
import { safeErrorMessage } from "./redaction.js";

export const PORTFOLIO_HEALTH_SCHEMA = "mindvault.portfolio-health/v1" as const;

/** Default Stellar base reserve in XLM (0.5 XLM = 5,000,000 stroops). */
export const DEFAULT_BASE_RESERVE_XLM = "0.5";

/** Default minimum spendable XLM above reserve before raising a warning. */
export const DEFAULT_LOW_XLM_THRESHOLD = "1";

/** Default minimum USDC balance before raising a low-USDC warning. */
export const DEFAULT_LOW_USDC_THRESHOLD = "5";

/** Default maximum concurrent Horizon account queries in flight. */
export const DEFAULT_MAX_CONCURRENCY = 4;

/** Hard upper bound on concurrency to protect Horizon rate limits. */
export const MAX_CONCURRENCY_LIMIT = 10;

const STROOPS_PER_UNIT = 10_000_000n;
/** Standard Stellar base fee (100 stroops = 0.00001 XLM) for tx runway estimates. */
const STANDARD_TX_FEE_STROOPS = 100n;

const DECIMAL_AMOUNT_PATTERN = /^\d+(?:\.\d{1,7})?$/;
const STELLAR_PUBLIC_KEY_PATTERN = /^G[A-Z2-7]{55}$/;

export type ProfileHealthStatus =
  "healthy" | "warning" | "critical" | "unfunded" | "no_wallet" | "error";

export type PortfolioWarningCode =
  | "NO_WALLET"
  | "UNFUNDED_ACCOUNT"
  | "LOW_XLM_RUNWAY"
  | "ZERO_SPENDABLE_XLM"
  | "MISSING_USDC_TRUSTLINE"
  | "LOW_USDC_BALANCE"
  | "LOOKUP_ERROR";

export interface PortfolioWarning {
  code: PortfolioWarningCode;
  message: string;
}

export interface XlmReserveBreakdown {
  balanceXlm: string;
  subentryCount: number;
  baseReserveXlm: string;
  minimumReserveXlm: string;
  spendableXlm: string;
  estimatedTxRunway: number;
}

export interface ProfileHealthReport {
  profile: string;
  active: boolean;
  network: "testnet" | "mainnet";
  address: string | null;
  status: ProfileHealthStatus;
  accountExists: boolean | null;
  xlm: XlmReserveBreakdown | null;
  hasUsdcTrustline: boolean | null;
  usdcBalance: string | null;
  warnings: PortfolioWarning[];
  remediationHints: string[];
  error: string | null;
}

export interface PortfolioHealthSummary {
  totalProfiles: number;
  healthy: number;
  warning: number;
  critical: number;
  unfunded: number;
  noWallet: number;
  errors: number;
  totalXlmBalance: string;
  totalSpendableXlm: string;
  totalUsdcBalance: string;
}

export interface PortfolioHealthReport {
  schema: typeof PORTFOLIO_HEALTH_SCHEMA;
  checkedAt: string;
  network: "testnet" | "mainnet";
  horizonUrl: string;
  thresholds: {
    minSpendableXlm: string;
    minUsdcBalance: string;
    baseReserveXlm: string;
  };
  concurrency: number;
  summary: PortfolioHealthSummary;
  profiles: ProfileHealthReport[];
}

export interface HorizonAccountBalance {
  asset_type: string;
  asset_code?: string;
  asset_issuer?: string;
  balance: string;
}

export interface HorizonAccountRecord {
  subentry_count?: number;
  balances?: HorizonAccountBalance[];
}

export type HorizonAccountLookupResult =
  { exists: true; account: HorizonAccountRecord } | { exists: false };

export type HorizonAccountFetcher = (publicKey: string) => Promise<HorizonAccountLookupResult>;

/** Parse a non-negative decimal amount (up to 7 fractional digits) into stroops. */
export function decimalToStroops(raw: string | number): bigint {
  const str = typeof raw === "number" ? raw.toFixed(7) : String(raw).trim();
  if (!DECIMAL_AMOUNT_PATTERN.test(str)) {
    throw new Error(`Invalid Stellar decimal amount: "${raw}"`);
  }
  const [whole, frac = ""] = str.split(".");
  const paddedFrac = frac.padEnd(7, "0").slice(0, 7);
  return BigInt(whole) * STROOPS_PER_UNIT + BigInt(paddedFrac);
}

/** Format stroops into a trimmed decimal string (e.g. `15000000n` -> `"1.5"`). */
export function stroopsToDecimal(stroops: bigint): string {
  const negative = stroops < 0n;
  const abs = negative ? -stroops : stroops;
  const whole = abs / STROOPS_PER_UNIT;
  const frac = (abs % STROOPS_PER_UNIT).toString().padStart(7, "0").replace(/0+$/, "");
  const body = frac.length > 0 ? `${whole}.${frac}` : whole.toString();
  return negative ? `-${body}` : body;
}

/**
 * Compute Stellar account minimum reserve and spendable XLM runway.
 *
 * Formula:
 *   minimumReserve = (2 + subentry_count) * base_reserve
 *   spendableXlm   = max(0, balance - minimumReserve)
 */
export function calculateXlmReserve(
  balanceXlm: string | number,
  subentryCount: number,
  baseReserveXlm: string | number = DEFAULT_BASE_RESERVE_XLM,
): XlmReserveBreakdown {
  const safeSubentries = Number.isFinite(subentryCount)
    ? Math.max(0, Math.floor(subentryCount))
    : 0;
  const balanceStroops = decimalToStroops(balanceXlm);
  const baseReserveStroops = decimalToStroops(baseReserveXlm);
  const minimumReserveStroops = BigInt(2 + safeSubentries) * baseReserveStroops;
  const spendableStroops =
    balanceStroops > minimumReserveStroops ? balanceStroops - minimumReserveStroops : 0n;
  const estimatedTxRunway = Number(spendableStroops / STANDARD_TX_FEE_STROOPS);

  return {
    balanceXlm: stroopsToDecimal(balanceStroops),
    subentryCount: safeSubentries,
    baseReserveXlm: stroopsToDecimal(baseReserveStroops),
    minimumReserveXlm: stroopsToDecimal(minimumReserveStroops),
    spendableXlm: stroopsToDecimal(spendableStroops),
    estimatedTxRunway,
  };
}

/**
 * Execute an async worker across `items` with a strict upper bound on
 * concurrent in-flight promises while preserving input order.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  maxConcurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(Math.floor(maxConcurrency), items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function runWorker(): Promise<void> {
    while (nextIndex < items.length) {
      const current = nextIndex;
      nextIndex += 1;
      results[current] = await worker(items[current], current);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

export interface EvaluatePortfolioHealthOptions {
  profiles: Record<string, WalletProfile>;
  activeProfile: string;
  network: "testnet" | "mainnet";
  horizonUrl: string;
  usdcIssuer: string;
  /** Optional subset of profile names to inspect (defaults to all profiles). */
  filterProfiles?: readonly string[];
  minSpendableXlm?: string;
  minUsdcBalance?: string;
  baseReserveXlm?: string;
  maxConcurrency?: number;
  fetchAccount: HorizonAccountFetcher;
  now?: () => Date;
}

function normalizeThreshold(raw: string | undefined, fallback: string, label: string): string {
  if (raw === undefined || raw.trim() === "") return fallback;
  const trimmed = raw.trim();
  if (!DECIMAL_AMOUNT_PATTERN.test(trimmed)) {
    throw new Error(`${label} must be a non-negative decimal string (e.g. "${fallback}").`);
  }
  return stroopsToDecimal(decimalToStroops(trimmed));
}

function normalizeConcurrency(raw: number | undefined): number {
  if (raw === undefined) return DEFAULT_MAX_CONCURRENCY;
  if (!Number.isFinite(raw) || raw < 1) return DEFAULT_MAX_CONCURRENCY;
  return Math.min(MAX_CONCURRENCY_LIMIT, Math.max(1, Math.floor(raw)));
}

function unfundedHint(address: string, network: "testnet" | "mainnet", minReserve: string): string {
  if (network === "testnet") {
    return `Fund ${address} via Stellar Friendbot (https://friendbot.stellar.org/?addr=${address}) to activate the testnet account.`;
  }
  return `Send at least ${minReserve} XLM to ${address} on Stellar mainnet to activate the account and satisfy base reserve.`;
}

function trustlineHint(address: string, usdcIssuer: string): string {
  return `Add a USDC trustline (issuer ${usdcIssuer}) to ${address} before attempting x402 payments.`;
}

function findUsdcBalance(
  balances: readonly HorizonAccountBalance[],
  usdcIssuer: string,
): HorizonAccountBalance | undefined {
  return balances.find(
    (b) =>
      (b.asset_type === "credit_alphanum4" || b.asset_type === "credit_alphanum12") &&
      b.asset_code === "USDC" &&
      b.asset_issuer === usdcIssuer,
  );
}

/**
 * Inspect all configured local profiles and produce a complete portfolio
 * health and XLM reserve runway report.
 */
export async function evaluatePortfolioHealth(
  options: EvaluatePortfolioHealthOptions,
): Promise<PortfolioHealthReport> {
  const minSpendableXlm = normalizeThreshold(
    options.minSpendableXlm,
    DEFAULT_LOW_XLM_THRESHOLD,
    "minSpendableXlm",
  );
  const minUsdcBalance = normalizeThreshold(
    options.minUsdcBalance,
    DEFAULT_LOW_USDC_THRESHOLD,
    "minUsdcBalance",
  );
  const baseReserveXlm = normalizeThreshold(
    options.baseReserveXlm,
    DEFAULT_BASE_RESERVE_XLM,
    "baseReserveXlm",
  );
  const concurrency = normalizeConcurrency(options.maxConcurrency);
  const minSpendableStroops = decimalToStroops(minSpendableXlm);
  const minUsdcStroops = decimalToStroops(minUsdcBalance);

  const filterSet =
    options.filterProfiles && options.filterProfiles.length > 0
      ? new Set(options.filterProfiles)
      : null;

  const profileNames = Object.keys(options.profiles)
    .filter((name) => !filterSet || filterSet.has(name))
    .sort((a, b) => a.localeCompare(b));

  const reports = await mapWithConcurrency(profileNames, concurrency, async (name) => {
    const profile = options.profiles[name];
    const effectiveNetwork = profile?.network ?? options.network;
    const address = profile?.wallet?.publicKey ?? null;
    const active = name === options.activeProfile;

    if (!address) {
      return {
        profile: name,
        active,
        network: effectiveNetwork,
        address: null,
        status: "no_wallet" as const,
        accountExists: null,
        xlm: null,
        hasUsdcTrustline: null,
        usdcBalance: null,
        warnings: [
          {
            code: "NO_WALLET" as const,
            message: `Profile "${name}" has no wallet configured.`,
          },
        ],
        remediationHints: [
          `Run mindvault_setup_wallet(profile: "${name}") or mindvault_import_wallet to configure a Stellar wallet.`,
        ],
        error: null,
      };
    }

    if (!STELLAR_PUBLIC_KEY_PATTERN.test(address)) {
      return {
        profile: name,
        active,
        network: effectiveNetwork,
        address,
        status: "error" as const,
        accountExists: null,
        xlm: null,
        hasUsdcTrustline: null,
        usdcBalance: null,
        warnings: [
          {
            code: "LOOKUP_ERROR" as const,
            message: "Stored wallet address is not a valid Stellar public key (G…, 56 chars).",
          },
        ],
        remediationHints: [
          `Re-import or recreate the wallet in profile "${name}" with mindvault_setup_wallet.`,
        ],
        error: "Invalid Stellar public key format.",
      };
    }

    let lookup: HorizonAccountLookupResult;
    try {
      lookup = await options.fetchAccount(address);
    } catch (err) {
      const errMsg = safeErrorMessage(err);
      return {
        profile: name,
        active,
        network: effectiveNetwork,
        address,
        status: "error" as const,
        accountExists: null,
        xlm: null,
        hasUsdcTrustline: null,
        usdcBalance: null,
        warnings: [
          {
            code: "LOOKUP_ERROR" as const,
            message: `Horizon account lookup failed: ${errMsg}`,
          },
        ],
        remediationHints: [
          `Verify Horizon connectivity (${options.horizonUrl}) and retry mindvault_portfolio_health.`,
        ],
        error: errMsg,
      };
    }

    if (!lookup.exists) {
      const zeroXlm = calculateXlmReserve("0", 0, baseReserveXlm);
      return {
        profile: name,
        active,
        network: effectiveNetwork,
        address,
        status: "unfunded" as const,
        accountExists: false,
        xlm: zeroXlm,
        hasUsdcTrustline: false,
        usdcBalance: "0",
        warnings: [
          {
            code: "UNFUNDED_ACCOUNT" as const,
            message: `Account ${address} does not exist on ${effectiveNetwork} Horizon (unfunded).`,
          },
        ],
        remediationHints: [
          unfundedHint(address, effectiveNetwork, zeroXlm.minimumReserveXlm),
          trustlineHint(address, options.usdcIssuer),
        ],
        error: null,
      };
    }

    const balances = lookup.account.balances ?? [];
    const nativeEntry = balances.find((b) => b.asset_type === "native");
    const nativeRaw = nativeEntry?.balance ?? "0";
    const xlm = calculateXlmReserve(nativeRaw, lookup.account.subentry_count ?? 0, baseReserveXlm);
    const spendableStroops = decimalToStroops(xlm.spendableXlm);

    const usdcEntry = findUsdcBalance(balances, options.usdcIssuer);
    const hasUsdcTrustline = Boolean(usdcEntry);
    const usdcStroops = usdcEntry ? decimalToStroops(usdcEntry.balance ?? "0") : 0n;
    const usdcBalance = stroopsToDecimal(usdcStroops);

    const warnings: PortfolioWarning[] = [];
    const remediationHints: string[] = [];

    if (spendableStroops === 0n) {
      const neededStroops =
        decimalToStroops(xlm.minimumReserveXlm) +
        minSpendableStroops -
        decimalToStroops(xlm.balanceXlm);
      const topUp = stroopsToDecimal(neededStroops > 0n ? neededStroops : minSpendableStroops);
      warnings.push({
        code: "ZERO_SPENDABLE_XLM",
        message: `No spendable XLM above Stellar minimum reserve (${xlm.balanceXlm} XLM balance vs ${xlm.minimumReserveXlm} XLM reserve for ${xlm.subentryCount} subentries).`,
      });
      remediationHints.push(
        effectiveNetwork === "testnet"
          ? `Top up ${address} by at least ${topUp} XLM (e.g. via Friendbot) to restore fee runway above the ${xlm.minimumReserveXlm} XLM reserve.`
          : `Top up ${address} by at least ${topUp} XLM to restore fee runway above the ${xlm.minimumReserveXlm} XLM reserve.`,
      );
    } else if (spendableStroops < minSpendableStroops) {
      const shortfall = stroopsToDecimal(minSpendableStroops - spendableStroops);
      warnings.push({
        code: "LOW_XLM_RUNWAY",
        message: `Spendable XLM (${xlm.spendableXlm}) is below warning threshold (${minSpendableXlm} XLM; ~${xlm.estimatedTxRunway} txs remaining).`,
      });
      remediationHints.push(
        `Add at least ${shortfall} XLM to ${address} to bring spendable runway above ${minSpendableXlm} XLM.`,
      );
    }

    if (!hasUsdcTrustline) {
      warnings.push({
        code: "MISSING_USDC_TRUSTLINE",
        message: `USDC trustline not found for issuer ${options.usdcIssuer}.`,
      });
      remediationHints.push(trustlineHint(address, options.usdcIssuer));
    } else if (usdcStroops < minUsdcStroops) {
      const usdcShortfall = stroopsToDecimal(minUsdcStroops - usdcStroops);
      warnings.push({
        code: "LOW_USDC_BALANCE",
        message: `USDC balance (${usdcBalance}) is below warning threshold (${minUsdcBalance} USDC).`,
      });
      remediationHints.push(
        `Fund ${address} with at least ${usdcShortfall} USDC to reach the ${minUsdcBalance} USDC target balance.`,
      );
    }

    const status: ProfileHealthStatus =
      spendableStroops === 0n ? "critical" : warnings.length > 0 ? "warning" : "healthy";

    return {
      profile: name,
      active,
      network: effectiveNetwork,
      address,
      status,
      accountExists: true,
      xlm,
      hasUsdcTrustline,
      usdcBalance,
      warnings,
      remediationHints,
      error: null,
    };
  });

  let totalXlmStroops = 0n;
  let totalSpendableStroops = 0n;
  let totalUsdcStroops = 0n;
  const counts = {
    healthy: 0,
    warning: 0,
    critical: 0,
    unfunded: 0,
    noWallet: 0,
    errors: 0,
  };

  for (const r of reports) {
    if (r.status === "healthy") counts.healthy += 1;
    else if (r.status === "warning") counts.warning += 1;
    else if (r.status === "critical") counts.critical += 1;
    else if (r.status === "unfunded") counts.unfunded += 1;
    else if (r.status === "no_wallet") counts.noWallet += 1;
    else if (r.status === "error") counts.errors += 1;

    if (r.xlm) {
      totalXlmStroops += decimalToStroops(r.xlm.balanceXlm);
      totalSpendableStroops += decimalToStroops(r.xlm.spendableXlm);
    }
    if (r.usdcBalance) {
      totalUsdcStroops += decimalToStroops(r.usdcBalance);
    }
  }

  return {
    schema: PORTFOLIO_HEALTH_SCHEMA,
    checkedAt: (options.now ?? (() => new Date()))().toISOString(),
    network: options.network,
    horizonUrl: options.horizonUrl,
    thresholds: {
      minSpendableXlm,
      minUsdcBalance,
      baseReserveXlm,
    },
    concurrency,
    summary: {
      totalProfiles: reports.length,
      ...counts,
      totalXlmBalance: stroopsToDecimal(totalXlmStroops),
      totalSpendableXlm: stroopsToDecimal(totalSpendableStroops),
      totalUsdcBalance: stroopsToDecimal(totalUsdcStroops),
    },
    profiles: reports,
  };
}

/** Render a concise operator-friendly summary of the portfolio health report. */
export function formatPortfolioHealthReport(report: PortfolioHealthReport): string {
  const lines: string[] = [
    `Portfolio health (${report.network}) — ${report.summary.totalProfiles} profile(s)`,
    `Horizon: ${report.horizonUrl}`,
    `Thresholds: spendable XLM >= ${report.thresholds.minSpendableXlm}, USDC >= ${report.thresholds.minUsdcBalance} (base reserve ${report.thresholds.baseReserveXlm} XLM, concurrency ${report.concurrency})`,
    `Summary: ${report.summary.healthy} healthy · ${report.summary.warning} warning · ${report.summary.critical} critical · ${report.summary.unfunded} unfunded · ${report.summary.noWallet} no-wallet · ${report.summary.errors} error`,
    `Totals: XLM ${report.summary.totalXlmBalance} (spendable ${report.summary.totalSpendableXlm}) · USDC ${report.summary.totalUsdcBalance}`,
  ];

  if (report.profiles.length === 0) {
    lines.push(
      "",
      "No matching local profiles configured. Run mindvault_setup_wallet to create one.",
    );
    return lines.join("\n");
  }

  lines.push("");
  for (const p of report.profiles) {
    const activeTag = p.active ? " [active]" : "";
    lines.push(`- ${p.profile}${activeTag} [${p.status.toUpperCase()}] (${p.network})`);
    if (p.address) lines.push(`    Address: ${p.address}`);
    if (p.xlm) {
      lines.push(
        `    XLM: ${p.xlm.balanceXlm} total · ${p.xlm.minimumReserveXlm} reserved (2 + ${p.xlm.subentryCount} subentries) · ${p.xlm.spendableXlm} spendable (~${p.xlm.estimatedTxRunway} txs)`,
      );
    }
    if (p.hasUsdcTrustline !== null) {
      lines.push(
        `    USDC: ${p.usdcBalance ?? "0"} (trustline: ${p.hasUsdcTrustline ? "present" : "missing"})`,
      );
    }
    for (const w of p.warnings) {
      lines.push(`    Warning [${w.code}]: ${w.message}`);
    }
    for (const hint of p.remediationHints) {
      lines.push(`    Hint: ${hint}`);
    }
  }

  return lines.join("\n");
}
