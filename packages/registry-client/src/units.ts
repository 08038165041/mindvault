/**
 * Authoritative 7-decimal Stellar USDC stroop <-> decimal conversion module.
 *
 * All arithmetic uses exact string parsing and BigInt integer math with zero
 * `Number` floating-point intermediates, avoiding precision loss and drift
 * across `server/`, `web/`, and `mcp/`.
 */

/** Number of decimal places for Stellar USDC (7 decimals). */
export const USDC_DECIMALS = 7;

/** Number of stroops per 1.0000000 USDC (10^7). */
export const STROOPS_PER_USDC = 10_000_000n;

/** Minimum signed 128-bit integer representable in Soroban (`-2^127`). */
export const I128_MIN = -(1n << 127n);

/** Maximum signed 128-bit integer representable in Soroban (`2^127 - 1`). */
export const I128_MAX = (1n << 127n) - 1n;

const SCIENTIFIC_NOTATION_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)[eE][+-]?\d+$/;
const UNSIGNED_DECIMAL_PATTERN = /^\d+(?:\.\d+)?$/;

export type UsdcValidationErrorCode =
  | "not_a_string"
  | "empty"
  | "scientific_notation"
  | "negative"
  | "too_many_decimals"
  | "invalid_format"
  | "overflow";

export type UsdcValidationResult =
  | { valid: true; stroops: bigint; normalized: string }
  | { valid: false; code: UsdcValidationErrorCode; error: string };

export interface ValidateUsdcOptions {
  /** Allow negative amounts (e.g. signed contract deltas). Defaults to `false`. */
  allowNegative?: boolean;
}

export interface StroopsToUsdcOptions {
  /**
   * Strip trailing fractional zeros (e.g. `"0.5000000"` -> `"0.5"`, `"1.0000000"` -> `"1"`).
   * Defaults to `true`.
   */
  trimTrailingZeros?: boolean;
  /** Allow negative stroops. Defaults to `false`. */
  allowNegative?: boolean;
}

/**
 * Validate a decimal USDC amount string and parse it to exact stroops (`bigint`).
 *
 * Rejects non-strings, empty strings, scientific notation, NaN/Infinity, negative
 * amounts (unless `allowNegative: true`), more than 7 decimal places, and values
 * outside Soroban `i128` bounds.
 */
export function validateUsdcAmount(
  amount: string,
  opts?: ValidateUsdcOptions,
): UsdcValidationResult {
  if (typeof amount !== "string") {
    return {
      valid: false,
      code: "not_a_string",
      error: "Invalid USDC amount: expected a string",
    };
  }

  const trimmed = amount.trim();
  if (trimmed.length === 0) {
    return {
      valid: false,
      code: "empty",
      error: "Invalid USDC amount: must not be empty",
    };
  }

  if (SCIENTIFIC_NOTATION_PATTERN.test(trimmed)) {
    return {
      valid: false,
      code: "scientific_notation",
      error: `Invalid USDC amount "${amount}": scientific notation is not allowed`,
    };
  }

  const allowNegative = opts?.allowNegative === true;
  const isNegative = trimmed.startsWith("-");
  if (isNegative && !allowNegative) {
    return {
      valid: false,
      code: "negative",
      error: `Invalid USDC amount "${amount}": negative amounts are not allowed`,
    };
  }

  const unsigned = isNegative ? trimmed.slice(1) : trimmed;
  if (!UNSIGNED_DECIMAL_PATTERN.test(unsigned)) {
    return {
      valid: false,
      code: "invalid_format",
      error: `Invalid USDC amount: "${amount}"`,
    };
  }

  const [whole, fraction = ""] = unsigned.split(".");
  if (fraction.length > USDC_DECIMALS) {
    return {
      valid: false,
      code: "too_many_decimals",
      error: `Too many decimal places in "${amount}": max ${USDC_DECIMALS}`,
    };
  }

  const paddedFraction = fraction.padEnd(USDC_DECIMALS, "0");
  const magnitude = BigInt(whole) * STROOPS_PER_USDC + BigInt(paddedFraction);
  const stroops = isNegative && magnitude > 0n ? -magnitude : magnitude;

  if (stroops < I128_MIN || stroops > I128_MAX) {
    return {
      valid: false,
      code: "overflow",
      error: `Invalid USDC amount "${amount}": exceeds i128 bounds`,
    };
  }

  return {
    valid: true,
    stroops,
    normalized: stroopsToUsdc(stroops, { allowNegative, trimTrailingZeros: true }),
  };
}

/**
 * Convert a non-negative USDC decimal string (e.g. `"0.50"`) to exact stroops (`bigint`).
 * Throws a descriptive error on invalid format, scientific notation, negative values,
 * more than 7 decimal places, or `i128` overflow.
 */
export function usdcToStroops(decimal: string): bigint {
  const result = validateUsdcAmount(decimal);
  if (!result.valid) {
    throw new Error(result.error);
  }
  return result.stroops;
}

/**
 * Convert an integer stroop count (`bigint`) to a USDC decimal string.
 *
 * By default strips trailing fractional zeros (e.g. `5_000_000n` -> `"0.5"`, `0n` -> `"0"`)
 * and rejects negative values. Pass `{ trimTrailingZeros: false }` for fixed 7-decimal
 * output (e.g. `"1.0000000"`), and `{ allowNegative: true }` for signed deltas.
 */
export function stroopsToUsdc(stroops: bigint, opts?: StroopsToUsdcOptions): string {
  if (typeof stroops !== "bigint") {
    throw new TypeError("stroops must be a bigint");
  }
  if (stroops < I128_MIN || stroops > I128_MAX) {
    throw new RangeError("stroops exceeds i128 bounds");
  }

  const allowNegative = opts?.allowNegative === true;
  if (!allowNegative && stroops < 0n) {
    throw new Error("stroops must be non-negative");
  }

  const trimTrailingZeros = opts?.trimTrailingZeros ?? true;
  const negative = stroops < 0n;
  const abs = negative ? -stroops : stroops;
  const whole = abs / STROOPS_PER_USDC;
  const fraction = abs % STROOPS_PER_USDC;
  const padded = fraction.toString().padStart(USDC_DECIMALS, "0");
  const sign = negative ? "-" : "";

  if (!trimTrailingZeros) {
    return `${sign}${whole}.${padded}`;
  }

  const trimmedFraction = padded.replace(/0+$/, "");
  return trimmedFraction.length > 0 ? `${sign}${whole}.${trimmedFraction}` : `${sign}${whole}`;
}
