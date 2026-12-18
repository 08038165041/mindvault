import { describe, it, expect } from "vitest";
import {
  I128_MAX,
  I128_MIN,
  STROOPS_PER_USDC,
  USDC_DECIMALS,
  stroopsToUsdc,
  usdcToStroops,
  validateUsdcAmount,
} from "./units.js";

describe("USDC unit constants", () => {
  it("matches Stellar 7-decimal stroop scale and i128 bounds", () => {
    expect(USDC_DECIMALS).toBe(7);
    expect(STROOPS_PER_USDC).toBe(10_000_000n);
    expect(I128_MIN).toBe(-(2n ** 127n));
    expect(I128_MAX).toBe(2n ** 127n - 1n);
  });
});

describe("validateUsdcAmount", () => {
  it("accepts valid non-negative decimal amounts and normalizes them", () => {
    expect(validateUsdcAmount("0")).toEqual({ valid: true, stroops: 0n, normalized: "0" });
    expect(validateUsdcAmount("0.0000000")).toEqual({ valid: true, stroops: 0n, normalized: "0" });
    expect(validateUsdcAmount("0.0000001")).toEqual({
      valid: true,
      stroops: 1n,
      normalized: "0.0000001",
    });
    expect(validateUsdcAmount("  12.500 ")).toEqual({
      valid: true,
      stroops: 125_000_000n,
      normalized: "12.5",
    });
    expect(validateUsdcAmount("9999999999.9999999")).toEqual({
      valid: true,
      stroops: 99_999_999_999_999_999n,
      normalized: "9999999999.9999999",
    });
  });

  it("supports allowNegative option including -0 and I128_MIN boundary", () => {
    expect(validateUsdcAmount("-0", { allowNegative: true })).toEqual({
      valid: true,
      stroops: 0n,
      normalized: "0",
    });
    expect(validateUsdcAmount("-1.25", { allowNegative: true })).toEqual({
      valid: true,
      stroops: -12_500_000n,
      normalized: "-1.25",
    });
    expect(
      validateUsdcAmount("-17014118346046923173168730371588.4105728", { allowNegative: true }),
    ).toEqual({
      valid: true,
      stroops: I128_MIN,
      normalized: "-17014118346046923173168730371588.4105728",
    });
  });

  it("rejects non-strings and empty inputs", () => {
    expect(validateUsdcAmount(null as unknown as string)).toMatchObject({
      valid: false,
      code: "not_a_string",
    });
    expect(validateUsdcAmount(10 as unknown as string)).toMatchObject({
      valid: false,
      code: "not_a_string",
    });
    expect(validateUsdcAmount("")).toMatchObject({ valid: false, code: "empty" });
    expect(validateUsdcAmount("   ")).toMatchObject({ valid: false, code: "empty" });
  });

  it("rejects scientific notation", () => {
    for (const sci of ["1e5", "1E5", "1.5e-2", ".5e3", "1.e2", "+1e2", "-1e5"]) {
      expect(validateUsdcAmount(sci), sci).toMatchObject({
        valid: false,
        code: "scientific_notation",
      });
    }
  });

  it("rejects negative amounts unless allowNegative is enabled", () => {
    expect(validateUsdcAmount("-1")).toMatchObject({ valid: false, code: "negative" });
    expect(validateUsdcAmount("-0.0000001")).toMatchObject({ valid: false, code: "negative" });
  });

  it("rejects malformed strings, NaN, Infinity, and bad punctuation", () => {
    for (const bad of ["NaN", "Infinity", "abc", "1.2.3", ".5", "1.", "+1", "0x10", "1,50"]) {
      expect(validateUsdcAmount(bad), bad).toMatchObject({
        valid: false,
        code: "invalid_format",
      });
    }
    expect(validateUsdcAmount("-Infinity", { allowNegative: true })).toMatchObject({
      valid: false,
      code: "invalid_format",
    });
  });

  it("rejects more than 7 decimal places", () => {
    const res = validateUsdcAmount("0.12345678");
    expect(res.valid).toBe(false);
    if (!res.valid) {
      expect(res.code).toBe("too_many_decimals");
      expect(res.error).toContain("Too many decimal places");
    }
  });

  it("rejects amounts exceeding i128 bounds", () => {
    expect(validateUsdcAmount("17014118346046923173168730371588.4105727")).toEqual({
      valid: true,
      stroops: I128_MAX,
      normalized: "17014118346046923173168730371588.4105727",
    });
    expect(validateUsdcAmount("17014118346046923173168730371588.4105728")).toMatchObject({
      valid: false,
      code: "overflow",
    });
    expect(
      validateUsdcAmount("-17014118346046923173168730371588.4105729", { allowNegative: true }),
    ).toMatchObject({
      valid: false,
      code: "overflow",
    });
  });
});

describe("usdcToStroops", () => {
  it("converts exact decimal strings using BigInt without floating-point drift", () => {
    expect(usdcToStroops("0")).toBe(0n);
    expect(usdcToStroops("0.0000001")).toBe(1n);
    expect(usdcToStroops("0.50")).toBe(5_000_000n);
    expect(usdcToStroops("1")).toBe(10_000_000n);
    expect(usdcToStroops("9999999999.9999999")).toBe(99_999_999_999_999_999n);
    expect(usdcToStroops("0.1") + usdcToStroops("0.2")).toBe(usdcToStroops("0.3"));
  });

  it("throws descriptive errors for invalid inputs", () => {
    expect(() => usdcToStroops("1e5")).toThrow(/scientific notation/);
    expect(() => usdcToStroops("-1")).toThrow(/Invalid USDC amount/);
    expect(() => usdcToStroops("NaN")).toThrow(/Invalid USDC amount/);
    expect(() => usdcToStroops("0.12345678")).toThrow(/Too many decimal places/);
    expect(() => usdcToStroops("17014118346046923173168730371588.4105728")).toThrow(/i128 bounds/);
  });
});

describe("stroopsToUsdc", () => {
  it("formats stroops with trailing zero trimming by default", () => {
    expect(stroopsToUsdc(0n)).toBe("0");
    expect(stroopsToUsdc(1n)).toBe("0.0000001");
    expect(stroopsToUsdc(5_000_000n)).toBe("0.5");
    expect(stroopsToUsdc(10_000_000n)).toBe("1");
    expect(stroopsToUsdc(99_999_999_999_999_999n)).toBe("9999999999.9999999");
  });

  it("supports fixed 7-decimal formatting when trimTrailingZeros is false", () => {
    expect(stroopsToUsdc(0n, { trimTrailingZeros: false })).toBe("0.0000000");
    expect(stroopsToUsdc(10_000_000n, { trimTrailingZeros: false })).toBe("1.0000000");
    expect(stroopsToUsdc(5_000_000n, { trimTrailingZeros: false })).toBe("0.5000000");
  });

  it("supports allowNegative option and rejects negative stroops by default", () => {
    expect(() => stroopsToUsdc(-1n)).toThrow(/non-negative/);
    expect(stroopsToUsdc(-1n, { allowNegative: true })).toBe("-0.0000001");
    expect(stroopsToUsdc(-15_000_000n, { allowNegative: true })).toBe("-1.5");
    expect(stroopsToUsdc(-15_000_000n, { allowNegative: true, trimTrailingZeros: false })).toBe(
      "-1.5000000",
    );
    expect(stroopsToUsdc(0n, { allowNegative: true })).toBe("0");
  });

  it("rejects non-bigint values and out-of-bounds i128 integers", () => {
    expect(() => stroopsToUsdc(10 as unknown as bigint)).toThrow(/bigint/);
    expect(() => stroopsToUsdc(I128_MAX + 1n)).toThrow(/i128 bounds/);
    expect(() => stroopsToUsdc(I128_MIN - 1n, { allowNegative: true })).toThrow(/i128 bounds/);
  });
});
