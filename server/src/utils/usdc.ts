export {
  USDC_DECIMALS,
  STROOPS_PER_USDC,
  I128_MIN,
  I128_MAX,
  usdcToStroops,
  stroopsToUsdc,
  validateUsdcAmount,
  type StroopsToUsdcOptions,
  type UsdcValidationErrorCode,
  type UsdcValidationResult,
  type ValidateUsdcOptions,
} from "@mindvault/registry-client";
export const USDC_DECIMALS = 7;
export const USDC_SCALE = 10_000_000n;

/**
 * Converts a USDC decimal string (e.g. "0.50") to an i128 integer with 7 decimal places.
 * Throws if the input has more than 7 decimal places or is not a valid number.
 */
export function usdcToStroops(amount: string): bigint {
  if (!/^\d+(\.\d+)?$/.test(amount)) {
    throw new Error(`Invalid USDC amount: "${amount}"`);
  }

  const [whole = "0", fraction = ""] = amount.split(".");

  if (fraction.length > USDC_DECIMALS) {
    throw new Error(`Too many decimal places in "${amount}": max ${USDC_DECIMALS}`);
  }

  const paddedFraction = fraction.padEnd(USDC_DECIMALS, "0");
  return BigInt(whole) * USDC_SCALE + BigInt(paddedFraction);
}

/**
 * Converts an i128 stroops integer back to a normalized USDC decimal string (e.g. "0.5").
 * Trailing zeros in the fractional part are trimmed.
 */
export function stroopsToUsdc(stroops: bigint): string {
  if (stroops < 0n) {
    throw new Error("stroops must be non-negative");
  }

  const whole = stroops / USDC_SCALE;
  const fraction = stroops % USDC_SCALE;

  const fractionStr = fraction.toString().padStart(USDC_DECIMALS, "0").replace(/0+$/, "");

  return fractionStr.length > 0 ? `${whole}.${fractionStr}` : `${whole}`;
}

/**
 * Formats exact integer stroops into a display USDC decimal string with at least
 * `minDecimals` fractional digits (default 4) while preserving all non-zero stroop
 * digits up to 7 decimal places so there is zero rounding mismatch with Soroban USDC.
 *
 * Examples (minDecimals = 4):
 * - 0n -> "0.0000"
 * - 50_000_000n -> "5.0000"
 * - 10_000n -> "0.0010"
 * - 1n -> "0.0000001"
 * - 12_345_678n -> "1.2345678"
 */
export function formatStroopsUsdc(stroops: bigint, minDecimals = 4): string {
  if (stroops < 0n) {
    throw new Error("stroops must be non-negative");
  }
  if (!Number.isInteger(minDecimals) || minDecimals < 0 || minDecimals > USDC_DECIMALS) {
    throw new Error(`minDecimals must be an integer between 0 and ${USDC_DECIMALS}`);
  }

  const whole = stroops / USDC_SCALE;
  const fraction = stroops % USDC_SCALE;
  const fullFraction = fraction.toString().padStart(USDC_DECIMALS, "0");
  const trimmed = fullFraction.replace(/0+$/, "");
  const padded = trimmed.length >= minDecimals ? trimmed : trimmed.padEnd(minDecimals, "0");

  return padded.length > 0 ? `${whole}.${padded}` : `${whole}`;
}

/**
 * Parses a Postgres BIGINT/NUMERIC aggregate or application value into an exact
 * non-negative bigint stroop count without passing through IEEE-754 floating point.
 */
export function parseStroops(value: bigint | number | string | null | undefined): bigint {
  if (value === null || value === undefined) {
    return 0n;
  }
  if (typeof value === "bigint") {
    if (value < 0n) {
      throw new Error("stroops must be non-negative");
    }
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`Invalid stroops number: ${value}`);
    }
    return BigInt(value);
  }

  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    return BigInt(trimmed);
  }
  // Postgres SUM(bigint)/NUMERIC can serialize integer results with zero fractional digits (e.g. "100.0000000").
  const numericMatch = /^(\d+)\.(0+)$/.exec(trimmed);
  if (numericMatch) {
    return BigInt(numericMatch[1]);
  }
  throw new Error(`Invalid stroops value: "${value}"`);
}

/**
 * Resolves a payment row's exact stroop value. Prefers stored `amountStroops` and
 * falls back to exact string parsing of `amount` for legacy rows without `amountStroops`.
 */
export function resolvePaymentStroops(payment: {
  amountStroops?: bigint | number | string | null;
  amount: string;
}): bigint {
  if (payment.amountStroops !== undefined && payment.amountStroops !== null) {
    return parseStroops(payment.amountStroops);
  }
  return usdcToStroops(payment.amount.trim());
}

/**
 * Normalizes a USDC decimal amount string into both its exact integer stroop count
 * and normalized display USDC string.
 */
export function normalizeUsdcAmount(amount: string): {
  amount: string;
  amountStroops: bigint;
} {
  const amountStroops = usdcToStroops(amount.trim());
  return {
    amount: stroopsToUsdc(amountStroops),
    amountStroops,
  };
}

/** Sums an iterable of exact stroop bigint values with zero precision loss. */
export function sumStroops(values: Iterable<bigint>): bigint {
  let total = 0n;
  for (const value of values) {
    if (value < 0n) {
      throw new Error("stroops must be non-negative");
    }
    total += value;
  }
  return total;
}

/**
 * Computes the exact integer-stroop average using half-up rounding, matching
 * PostgreSQL `ROUND(AVG(amount_stroops::numeric))` for non-negative values.
 */
export function averageStroops(totalStroops: bigint, count: number | bigint): bigint {
  if (totalStroops < 0n) {
    throw new Error("stroops must be non-negative");
  }
  const divisor = typeof count === "bigint" ? count : BigInt(count);
  if (divisor < 0n) {
    throw new Error("count must be non-negative");
  }
  if (divisor === 0n) {
    return 0n;
  }
  return (totalStroops * 2n + divisor) / (2n * divisor);
}
