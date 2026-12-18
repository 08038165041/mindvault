/**
 * Standardized Stellar StrKey (account G..., contract C..., secret seed S...)
 * and transaction hash validation helpers.
 *
 * Uses `@stellar/stellar-sdk`'s {@link StrKey} CRC16 checksum verification so
 * corrupted or wrong-prefix keys are rejected deterministically without
 * regex drift, and assertion errors never echo secret seeds.
 */

import { StrKey } from "@stellar/stellar-sdk";

const TX_HASH_PATTERN = /^[0-9a-fA-F]{64}$/;
const SECRET_LIKE_PATTERN = /^S[A-Z2-7]{15,}$/i;
const ACCOUNT_SHAPE_PATTERN = /^G[A-Z2-7]{55}$/;
const CONTRACT_SHAPE_PATTERN = /^C[A-Z2-7]{55}$/;

/** Return true if `value` is a valid Ed25519 Stellar account public key (`G...`). */
export function isValidAccountId(value: unknown): value is string {
  return typeof value === "string" && StrKey.isValidEd25519PublicKey(value);
}

/** Alias for {@link isValidAccountId}. */
export const isValidPublicKey = isValidAccountId;

/** Return true if `value` is a valid Soroban contract ID (`C...`) with a valid CRC16 checksum. */
export function isValidContractId(value: unknown): value is string {
  return typeof value === "string" && StrKey.isValidContract(value);
}

/** Return true if `value` is a valid Ed25519 Stellar secret seed (`S...`) with a valid CRC16 checksum. */
export function isValidSecretSeed(value: unknown): value is string {
  return typeof value === "string" && StrKey.isValidEd25519SecretSeed(value);
}

/** Return true if `value` is a strict 64-character hexadecimal transaction hash. */
export function isValidTxHash(value: unknown): value is string {
  return typeof value === "string" && TX_HASH_PATTERN.test(value);
}

/** Alias for {@link isValidTxHash}. */
export const isValidTransactionHash = isValidTxHash;

/** Return true if `value` is a valid Stellar secret seed or matches secret-seed shape (`S...`). */
export function looksLikeSecretSeed(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return StrKey.isValidEd25519SecretSeed(trimmed) || SECRET_LIKE_PATTERN.test(trimmed);
}

/** Replace any Stellar secret seed or `S...` seed-shaped token in `text` with `[REDACTED]`. */
export function redactSecretSeed(text: string): string {
  return text.replace(/\bS[A-Z2-7]{15,}\b/gi, "[REDACTED]");
}

/**
 * Assert that `value` is a valid Stellar contract ID (`C...`).
 * Throws a descriptive error if invalid and never echoes secret seeds.
 */
export function assertValidContractId(value: unknown, label = "contract ID"): string {
  if (isValidContractId(value)) {
    return value;
  }
  if (typeof value !== "string") {
    throw new Error(
      `Invalid ${label}: expected a Stellar contract ID (C...), received ${typeof value}.`,
    );
  }
  if (looksLikeSecretSeed(value)) {
    throw new Error(
      `Invalid ${label}: expected a Stellar contract ID (C...), received a secret seed ([REDACTED]).`,
    );
  }
  if (isValidAccountId(value)) {
    throw new Error(
      `Invalid ${label}: expected a Stellar contract ID (C...), received an account public key (G...).`,
    );
  }
  if (value.trim().length === 0) {
    throw new Error(`Invalid ${label}: expected a non-empty Stellar contract ID (C...).`);
  }
  if (CONTRACT_SHAPE_PATTERN.test(value)) {
    throw new Error(
      `Invalid ${label}: Stellar contract ID failed StrKey CRC16 checksum validation.`,
    );
  }
  throw new Error(
    `Invalid ${label}: expected a 56-character Stellar contract ID starting with "C" and a valid StrKey checksum.`,
  );
}

/**
 * Assert that `value` is a valid Stellar Ed25519 account public key (`G...`).
 * Throws a descriptive error if invalid and never echoes secret seeds.
 */
export function assertValidAccountId(value: unknown, label = "account ID"): string {
  if (isValidAccountId(value)) {
    return value;
  }
  if (typeof value !== "string") {
    throw new Error(
      `Invalid ${label}: expected a Stellar account public key (G...), received ${typeof value}.`,
    );
  }
  if (looksLikeSecretSeed(value)) {
    throw new Error(
      `Invalid ${label}: expected a Stellar account public key (G...), received a secret seed ([REDACTED]).`,
    );
  }
  if (isValidContractId(value)) {
    throw new Error(
      `Invalid ${label}: expected a Stellar account public key (G...), received a contract ID (C...).`,
    );
  }
  if (value.trim().length === 0) {
    throw new Error(`Invalid ${label}: expected a non-empty Stellar account public key (G...).`);
  }
  if (ACCOUNT_SHAPE_PATTERN.test(value)) {
    throw new Error(
      `Invalid ${label}: Stellar account public key failed StrKey CRC16 checksum validation.`,
    );
  }
  throw new Error(
    `Invalid ${label}: expected a 56-character Stellar account public key starting with "G" and a valid StrKey checksum.`,
  );
}

/**
 * Assert that `value` is a valid 64-character hexadecimal transaction hash.
 * Throws a descriptive error if invalid and never echoes secret seeds.
 */
export function assertValidTxHash(value: unknown, label = "transaction hash"): string {
  if (isValidTxHash(value)) {
    return value;
  }
  if (typeof value !== "string") {
    throw new Error(
      `Invalid ${label}: expected a 64-character hex transaction hash, received ${typeof value}.`,
    );
  }
  if (looksLikeSecretSeed(value)) {
    throw new Error(
      `Invalid ${label}: expected a 64-character hex transaction hash, received a secret seed ([REDACTED]).`,
    );
  }
  throw new Error(
    `Invalid ${label}: expected a 64-character hexadecimal Stellar transaction hash.`,
  );
}
