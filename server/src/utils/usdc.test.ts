import { describe, it, expect } from "vitest";
import {
  USDC_DECIMALS,
  USDC_SCALE,
  averageStroops,
  formatStroopsUsdc,
  normalizeUsdcAmount,
  parseStroops,
  resolvePaymentStroops,
  stroopsToUsdc,
  sumStroops,
  usdcToStroops,
} from "./usdc.js";

describe("usdcToStroops", () => {
  it("converts a simple decimal string", () => {
    expect(usdcToStroops("0.50")).toBe(5_000_000n);
  });

  it("converts a whole number string", () => {
    expect(usdcToStroops("1")).toBe(10_000_000n);
  });

  it("converts zero", () => {
    expect(usdcToStroops("0")).toBe(0n);
  });

  it("converts max 7 decimal places", () => {
    expect(usdcToStroops("0.1234567")).toBe(1_234_567n);
  });

  it("converts single stroop (0.0000001)", () => {
    expect(usdcToStroops("0.0000001")).toBe(1n);
  });

  it("handles fractional with fewer than 7 places (pads right)", () => {
    expect(usdcToStroops("1.5")).toBe(15_000_000n);
  });

  it("handles large whole + fraction beyond Number.MAX_SAFE_INTEGER", () => {
    expect(usdcToStroops("100.0000001")).toBe(1_000_000_001n);
    expect(usdcToStroops("9007199254.7409931")).toBe(90_071_992_547_409_931n);
  });

  it("throws on more than 7 decimal places", () => {
    expect(() => usdcToStroops("0.12345678")).toThrow(/Too many decimal places/);
  });

  it("throws on non-numeric input", () => {
    expect(() => usdcToStroops("abc")).toThrow(/Invalid USDC amount/);
  });

  it("throws on negative string", () => {
    expect(() => usdcToStroops("-1")).toThrow(/Invalid USDC amount/);
  });
});

describe("stroopsToUsdc", () => {
  it("converts back to decimal string", () => {
    expect(stroopsToUsdc(5_000_000n)).toBe("0.5");
  });

  it("converts zero", () => {
    expect(stroopsToUsdc(0n)).toBe("0");
  });

  it("converts a whole number of stroops", () => {
    expect(stroopsToUsdc(10_000_000n)).toBe("1");
  });

  it("converts a single stroop accurately", () => {
    expect(stroopsToUsdc(1n)).toBe("0.0000001");
  });

  it("strips trailing zeros", () => {
    expect(stroopsToUsdc(1_234_567n)).toBe("0.1234567");
  });

  it("round-trips with usdcToStroops", () => {
    const cases = ["0.50", "1", "0.0000001", "100.0000001", "0.1234567"];
    for (const c of cases) {
      expect(stroopsToUsdc(usdcToStroops(c))).toBe(
        c.includes(".") ? `${BigInt(c.split(".")[0])}.${c.split(".")[1].replace(/0+$/, "")}` : c,
      );
    }
  });

  it("throws on negative stroops", () => {
    expect(() => stroopsToUsdc(-1n)).toThrow(/non-negative/);
  });
});

describe("formatStroopsUsdc", () => {
  it("preserves 4-decimal display formatting for backward compatibility", () => {
    expect(formatStroopsUsdc(0n)).toBe("0.0000");
    expect(formatStroopsUsdc(50_000_000n)).toBe("5.0000");
    expect(formatStroopsUsdc(5_000_000n)).toBe("0.5000");
    expect(formatStroopsUsdc(10_000n)).toBe("0.0010");
  });

  it("preserves full 7-decimal stroop precision without rounding loss", () => {
    expect(formatStroopsUsdc(1n)).toBe("0.0000001");
    expect(formatStroopsUsdc(12_345_678n)).toBe("1.2345678");
    expect(formatStroopsUsdc(10_000_001n)).toBe("1.0000001");
    expect(formatStroopsUsdc(90_071_992_547_409_931n)).toBe("9007199254.7409931");
  });

  it("round-trips losslessly back to exact stroops for all precisions", () => {
    const samples = [
      0n,
      1n,
      10n,
      100n,
      1_000n,
      10_000n,
      50_000_000n,
      12_345_678n,
      9_223_372_036_854_775_807n, // INT64_MAX
      18_446_744_073_709_551_615n, // > INT64_MAX (Postgres NUMERIC sum)
    ];
    for (const s of samples) {
      expect(usdcToStroops(formatStroopsUsdc(s))).toBe(s);
    }
  });

  it("validates minDecimals bounds and negative stroops", () => {
    expect(() => formatStroopsUsdc(-1n)).toThrow(/non-negative/);
    expect(() => formatStroopsUsdc(10n, -1)).toThrow(/minDecimals/);
    expect(() => formatStroopsUsdc(10n, USDC_DECIMALS + 1)).toThrow(/minDecimals/);
    expect(USDC_SCALE).toBe(10_000_000n);
  });
});

describe("parseStroops / resolvePaymentStroops / normalizeUsdcAmount", () => {
  it("parses bigint, safe numbers, integer strings, and Postgres NUMERIC strings", () => {
    expect(parseStroops(null)).toBe(0n);
    expect(parseStroops(undefined)).toBe(0n);
    expect(parseStroops(1n)).toBe(1n);
    expect(parseStroops(42)).toBe(42n);
    expect(parseStroops("9223372036854775807")).toBe(9_223_372_036_854_775_807n);
    expect(parseStroops("10000.0000000")).toBe(10_000n);
  });

  it("rejects negative, fractional, or unsafe inputs", () => {
    expect(() => parseStroops(-1n)).toThrow(/non-negative/);
    expect(() => parseStroops(1.5)).toThrow(/Invalid stroops number/);
    expect(() => parseStroops(Number.MAX_SAFE_INTEGER + 1)).toThrow(/Invalid stroops number/);
    expect(() => parseStroops("10.5")).toThrow(/Invalid stroops value/);
    expect(() => parseStroops("abc")).toThrow(/Invalid stroops value/);
  });

  it("resolves amountStroops when present and falls back to exact amount parsing for legacy rows", () => {
    expect(resolvePaymentStroops({ amount: "5.00", amountStroops: 50_000_000n })).toBe(50_000_000n);
    expect(resolvePaymentStroops({ amount: "0.0000001", amountStroops: "1" })).toBe(1n);
    expect(resolvePaymentStroops({ amount: "5.00" })).toBe(50_000_000n);
    expect(resolvePaymentStroops({ amount: "0.0000001", amountStroops: null })).toBe(1n);
  });

  it("normalizes display USDC and exact stroops together", () => {
    expect(normalizeUsdcAmount("0.50")).toEqual({ amount: "0.5", amountStroops: 5_000_000n });
    expect(normalizeUsdcAmount(" 0.0000001 ")).toEqual({
      amount: "0.0000001",
      amountStroops: 1n,
    });
  });
});

describe("sumStroops / averageStroops", () => {
  it("sums 10,000 fractional 0.0000001 USDC payments with zero float drift", () => {
    const payments = Array.from({ length: 10_000 }, () => usdcToStroops("0.0000001"));
    const total = sumStroops(payments);
    expect(total).toBe(10_000n);
    expect(stroopsToUsdc(total)).toBe("0.001");
    expect(formatStroopsUsdc(total)).toBe("0.0010");
  });

  it("handles large 64-bit sums exceeding Number.MAX_SAFE_INTEGER and INT64_MAX", () => {
    const int64Max = 9_223_372_036_854_775_807n;
    const total = sumStroops([int64Max, int64Max, 1n]);
    expect(total).toBe(18_446_744_073_709_551_615n);
    expect(formatStroopsUsdc(total)).toBe("1844674407370.9551615");
  });

  it("computes exact half-up integer stroop averages matching Postgres ROUND(AVG)", () => {
    expect(averageStroops(0n, 0)).toBe(0n);
    expect(averageStroops(1n, 2)).toBe(1n); // 0.5 -> 1
    expect(averageStroops(2n, 3)).toBe(1n); // 0.666... -> 1
    expect(averageStroops(1n, 3)).toBe(0n); // 0.333... -> 0
    expect(averageStroops(3n, 2)).toBe(2n); // 1.5 -> 2
    expect(averageStroops(10_000n, 10_000)).toBe(1n);
    expect(averageStroops(9_223_372_036_854_775_807n, 1)).toBe(9_223_372_036_854_775_807n);
  });
});
