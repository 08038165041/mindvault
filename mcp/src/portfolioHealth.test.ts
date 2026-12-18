/**
 * Unit tests for multi-wallet batch balance and XLM reserve runway monitor (#434).
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_BASE_RESERVE_XLM,
  calculateXlmReserve,
  decimalToStroops,
  evaluatePortfolioHealth,
  formatPortfolioHealthReport,
  mapWithConcurrency,
  stroopsToDecimal,
  type HorizonAccountLookupResult,
} from "./portfolioHealth.js";
import type { WalletProfile } from "./profiles.js";

const TESTNET_USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

function addr(char: string): string {
  return `G${char.repeat(55)}`;
}

describe("Stellar XLM reserve math (#434)", () => {
  it("accurately computes spendable XLM = balance - (2 + subentry_count) * base_reserve", () => {
    // 0 subentries: minimum reserve = (2 + 0) * 0.5 = 1.0 XLM
    const zeroSub = calculateXlmReserve("10.0000000", 0);
    expect(zeroSub.minimumReserveXlm).toBe("1");
    expect(zeroSub.spendableXlm).toBe("9");
    expect(zeroSub.estimatedTxRunway).toBe(900_000);

    // 3 subentries: minimum reserve = (2 + 3) * 0.5 = 2.5 XLM
    const threeSub = calculateXlmReserve("5.7500000", 3);
    expect(threeSub.minimumReserveXlm).toBe("2.5");
    expect(threeSub.spendableXlm).toBe("3.25");

    // Floating-point edge case (1.1 - 1.0 must equal exact "0.1", never 0.10000000000000009)
    const exact = calculateXlmReserve("1.1", 0, DEFAULT_BASE_RESERVE_XLM);
    expect(exact.minimumReserveXlm).toBe("1");
    expect(exact.spendableXlm).toBe("0.1");
  });

  it("clamps spendable XLM to 0 when balance is at or below minimum reserve", () => {
    const atFloor = calculateXlmReserve("1.5", 1);
    expect(atFloor.minimumReserveXlm).toBe("1.5");
    expect(atFloor.spendableXlm).toBe("0");
    expect(atFloor.estimatedTxRunway).toBe(0);

    const belowFloor = calculateXlmReserve("1.2", 2);
    expect(belowFloor.minimumReserveXlm).toBe("2");
    expect(belowFloor.spendableXlm).toBe("0");
  });

  it("supports custom base reserve values", () => {
    const custom = calculateXlmReserve("10", 2, "1.0");
    expect(custom.minimumReserveXlm).toBe("4");
    expect(custom.spendableXlm).toBe("6");
  });

  it("round-trips stroop conversions without precision loss", () => {
    expect(stroopsToDecimal(decimalToStroops("123.4567891"))).toBe("123.4567891");
    expect(stroopsToDecimal(decimalToStroops("0.0000001"))).toBe("0.0000001");
  });
});

describe("bounded concurrency capping (#434)", () => {
  it("never exceeds maxConcurrency in flight while preserving order", async () => {
    const items = Array.from({ length: 12 }, (_, i) => i);
    let inFlight = 0;
    let peakInFlight = 0;

    const results = await mapWithConcurrency(items, 4, async (item) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return item * 10;
    });

    expect(peakInFlight).toBeLessThanOrEqual(4);
    expect(peakInFlight).toBeGreaterThan(1);
    expect(results).toEqual(items.map((i) => i * 10));
  });

  it("caps Horizon queries at maxConcurrency inside evaluatePortfolioHealth", async () => {
    const profiles: Record<string, WalletProfile> = {};
    for (let i = 0; i < 10; i++) {
      const ch = "ABCDEFGHIJ"[i];
      profiles[`agent-${i}`] = {
        wallet: { publicKey: addr(ch), secretKey: `S${ch.repeat(55)}` },
        network: "testnet",
      };
    }

    let inFlight = 0;
    let peakInFlight = 0;

    const report = await evaluatePortfolioHealth({
      profiles,
      activeProfile: "agent-0",
      network: "testnet",
      horizonUrl: "https://horizon-testnet.stellar.org",
      usdcIssuer: TESTNET_USDC_ISSUER,
      maxConcurrency: 3,
      fetchAccount: async () => {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        return {
          exists: true,
          account: {
            subentry_count: 1,
            balances: [
              { asset_type: "native", balance: "20.0000000" },
              {
                asset_type: "credit_alphanum4",
                asset_code: "USDC",
                asset_issuer: TESTNET_USDC_ISSUER,
                balance: "15.0000000",
              },
            ],
          },
        };
      },
    });

    expect(peakInFlight).toBeLessThanOrEqual(3);
    expect(report.concurrency).toBe(3);
    expect(report.summary.totalProfiles).toBe(10);
    expect(report.summary.healthy).toBe(10);
  });
});

describe("evaluatePortfolioHealth per-profile diagnostics and isolation (#434)", () => {
  it("reports healthy, missing trustline, unfunded, critical reserve, no-wallet, and lookup errors without failing the report", async () => {
    const profiles: Record<string, WalletProfile> = {
      healthy: {
        wallet: { publicKey: addr("A"), secretKey: "S" + "A".repeat(55) },
        network: "testnet",
      },
      noTrustline: {
        wallet: { publicKey: addr("B"), secretKey: "S" + "B".repeat(55) },
        network: "testnet",
      },
      unfunded: {
        wallet: { publicKey: addr("C"), secretKey: "S" + "C".repeat(55) },
        network: "testnet",
      },
      lowReserve: {
        wallet: { publicKey: addr("D"), secretKey: "S" + "D".repeat(55) },
        network: "mainnet",
      },
      failingRpc: {
        wallet: { publicKey: addr("E"), secretKey: "S" + "E".repeat(55) },
        network: "testnet",
      },
      emptyProfile: {},
    };

    const fixtures: Record<string, () => Promise<HorizonAccountLookupResult>> = {
      [addr("A")]: async () => ({
        exists: true,
        account: {
          subentry_count: 1,
          balances: [
            { asset_type: "native", balance: "10.0000000" },
            {
              asset_type: "credit_alphanum4",
              asset_code: "USDC",
              asset_issuer: TESTNET_USDC_ISSUER,
              balance: "25.0000000",
            },
          ],
        },
      }),
      [addr("B")]: async () => ({
        exists: true,
        account: {
          subentry_count: 0,
          balances: [{ asset_type: "native", balance: "8.0000000" }],
        },
      }),
      [addr("C")]: async () => ({ exists: false }),
      [addr("D")]: async () => ({
        exists: true,
        account: {
          subentry_count: 4,
          balances: [
            // minimum reserve = (2 + 4) * 0.5 = 3.0 XLM; balance is 3.0 -> 0 spendable
            { asset_type: "native", balance: "3.0000000" },
            {
              asset_type: "credit_alphanum4",
              asset_code: "USDC",
              asset_issuer: TESTNET_USDC_ISSUER,
              balance: "2.0000000",
            },
          ],
        },
      }),
      [addr("E")]: async () => {
        throw new Error("ECONNRESET");
      },
    };

    const report = await evaluatePortfolioHealth({
      profiles,
      activeProfile: "healthy",
      network: "testnet",
      horizonUrl: "https://horizon-testnet.stellar.org",
      usdcIssuer: TESTNET_USDC_ISSUER,
      minSpendableXlm: "2",
      minUsdcBalance: "5",
      fetchAccount: (pub) => fixtures[pub](),
      now: () => new Date("2026-01-01T00:00:00.000Z"),
    });

    expect(report.summary).toEqual({
      totalProfiles: 6,
      healthy: 1,
      warning: 1,
      critical: 1,
      unfunded: 1,
      noWallet: 1,
      errors: 1,
      totalXlmBalance: "21",
      totalSpendableXlm: "15.5",
      totalUsdcBalance: "27",
    });

    const byName = new Map(report.profiles.map((p) => [p.profile, p]));

    expect(byName.get("healthy")?.status).toBe("healthy");
    expect(byName.get("healthy")?.xlm?.spendableXlm).toBe("8.5");
    expect(byName.get("healthy")?.hasUsdcTrustline).toBe(true);

    const noTrust = byName.get("noTrustline")!;
    expect(noTrust.status).toBe("warning");
    expect(noTrust.hasUsdcTrustline).toBe(false);
    expect(noTrust.warnings.map((w) => w.code)).toContain("MISSING_USDC_TRUSTLINE");
    expect(noTrust.remediationHints.some((h) => /USDC trustline/i.test(h))).toBe(true);

    const unfunded = byName.get("unfunded")!;
    expect(unfunded.status).toBe("unfunded");
    expect(unfunded.accountExists).toBe(false);
    expect(unfunded.remediationHints.some((h) => /Friendbot/i.test(h))).toBe(true);

    const critical = byName.get("lowReserve")!;
    expect(critical.status).toBe("critical");
    expect(critical.xlm?.minimumReserveXlm).toBe("3");
    expect(critical.xlm?.spendableXlm).toBe("0");
    expect(critical.warnings.map((w) => w.code)).toEqual(
      expect.arrayContaining(["ZERO_SPENDABLE_XLM", "LOW_USDC_BALANCE"]),
    );

    const failed = byName.get("failingRpc")!;
    expect(failed.status).toBe("error");
    expect(failed.error).toContain("ECONNRESET");

    expect(byName.get("emptyProfile")?.status).toBe("no_wallet");

    const rendered = formatPortfolioHealthReport(report);
    expect(rendered).toContain("Portfolio health (testnet)");
    expect(rendered).toContain("MISSING_USDC_TRUSTLINE");
    expect(rendered).toContain("Friendbot");
  });
});
