import { describe, it, expect } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import {
  assertValidAccountId,
  assertValidContractId,
  assertValidTxHash,
  isValidAccountId,
  isValidContractId,
  isValidPublicKey,
  isValidSecretSeed,
  isValidTransactionHash,
  isValidTxHash,
  looksLikeSecretSeed,
  redactSecretSeed,
} from "./identifiers.js";

const VALID_ACCOUNT_ID = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const VALID_CONTRACT_ID = "CDQKUIADLO5S5WEHEUTTXX2M45WAHVRU2PBEBD6ZGDKMOP5A72FJ3OD4";
const VALID_TX_HASH = "a".repeat(64);
const VALID_TX_HASH_UPPER = "0123456789ABCDEF".repeat(4);

// Flip the last character of a valid StrKey so length & base32 charset remain valid
// while the CRC16 checksum is corrupted.
function corruptChecksum(strkey: string): string {
  const last = strkey.slice(-1);
  const replacement = last === "A" ? "B" : "A";
  return `${strkey.slice(0, -1)}${replacement}`;
}

describe("StrKey and tx hash predicates", () => {
  it("accepts valid account IDs, contract IDs, secret seeds, and 64-hex tx hashes", () => {
    const kp = Keypair.random();
    const secret = kp.secret();
    const pub = kp.publicKey();

    expect(isValidAccountId(VALID_ACCOUNT_ID)).toBe(true);
    expect(isValidPublicKey(pub)).toBe(true);
    expect(isValidContractId(VALID_CONTRACT_ID)).toBe(true);
    expect(isValidSecretSeed(secret)).toBe(true);
    expect(isValidTxHash(VALID_TX_HASH)).toBe(true);
    expect(isValidTransactionHash(VALID_TX_HASH_UPPER)).toBe(true);
  });

  it("rejects corrupted StrKey checksums (valid length and base32 charset)", () => {
    const kp = Keypair.random();
    const badAccount = corruptChecksum(VALID_ACCOUNT_ID);
    const badContract = corruptChecksum(VALID_CONTRACT_ID);
    const badSecret = corruptChecksum(kp.secret());
    const allZeroContract = `C${"A".repeat(55)}`;

    expect(badAccount).toMatch(/^G[A-Z2-7]{55}$/);
    expect(badContract).toMatch(/^C[A-Z2-7]{55}$/);
    expect(badSecret).toMatch(/^S[A-Z2-7]{55}$/);

    expect(isValidAccountId(badAccount)).toBe(false);
    expect(isValidContractId(badContract)).toBe(false);
    expect(isValidContractId(allZeroContract)).toBe(false);
    expect(isValidSecretSeed(badSecret)).toBe(false);
  });

  it("rejects wrong prefixes and non-string or malformed values", () => {
    const secret = Keypair.random().secret();

    expect(isValidAccountId(VALID_CONTRACT_ID)).toBe(false);
    expect(isValidAccountId(secret)).toBe(false);
    expect(isValidAccountId(` ${VALID_ACCOUNT_ID}`)).toBe(false);
    expect(isValidAccountId("")).toBe(false);
    expect(isValidAccountId(null)).toBe(false);

    expect(isValidContractId(VALID_ACCOUNT_ID)).toBe(false);
    expect(isValidContractId(secret)).toBe(false);
    expect(isValidContractId(`${VALID_CONTRACT_ID} `)).toBe(false);
    expect(isValidContractId(123)).toBe(false);

    expect(isValidSecretSeed(VALID_ACCOUNT_ID)).toBe(false);
    expect(isValidSecretSeed(VALID_CONTRACT_ID)).toBe(false);
    expect(isValidSecretSeed(undefined)).toBe(false);

    expect(isValidTxHash(`0x${VALID_TX_HASH}`)).toBe(false);
    expect(isValidTxHash("a".repeat(63))).toBe(false);
    expect(isValidTxHash("a".repeat(65))).toBe(false);
    expect(isValidTxHash("g".repeat(64))).toBe(false);
    expect(isValidTxHash(null)).toBe(false);
  });
});

describe("secret-redaction helpers", () => {
  it("detects and redacts valid and malformed secret seeds", () => {
    const secret = Keypair.random().secret();
    const corruptedSecret = corruptChecksum(secret);

    expect(looksLikeSecretSeed(secret)).toBe(true);
    expect(looksLikeSecretSeed(corruptedSecret)).toBe(true);
    expect(looksLikeSecretSeed(VALID_ACCOUNT_ID)).toBe(false);
    expect(looksLikeSecretSeed(123)).toBe(false);

    const redacted = redactSecretSeed(`bad secret=${secret} and other=${corruptedSecret}`);
    expect(redacted).not.toContain(secret);
    expect(redacted).not.toContain(corruptedSecret);
    expect(redacted).toBe("bad secret=[REDACTED] and other=[REDACTED]");
  });
});

describe("assertValidContractId", () => {
  it("returns valid contract IDs unchanged", () => {
    expect(assertValidContractId(VALID_CONTRACT_ID)).toBe(VALID_CONTRACT_ID);
  });

  it("rejects secret seeds without echoing the secret", () => {
    const secret = Keypair.random().secret();
    let caught: unknown;
    try {
      assertValidContractId(secret, "VAULT_REGISTRY_CONTRACT_ID");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toContain("VAULT_REGISTRY_CONTRACT_ID");
    expect(message).toContain("[REDACTED]");
    expect(message).not.toContain(secret);
    expect(message).not.toContain(secret.slice(0, 8));
  });

  it("rejects account keys, bad checksums, empty strings, wrong types, and malformed IDs", () => {
    expect(() => assertValidContractId(123)).toThrow(/received number/);
    expect(() => assertValidContractId(VALID_ACCOUNT_ID)).toThrow(/account public key \(G\.\.\.\)/);
    expect(() => assertValidContractId("   ")).toThrow(/non-empty/);
    expect(() => assertValidContractId(corruptChecksum(VALID_CONTRACT_ID))).toThrow(/CRC16/);
    expect(() => assertValidContractId("not-a-contract")).toThrow(/starting with "C"/);
  });
});

describe("assertValidAccountId", () => {
  it("returns valid account IDs unchanged", () => {
    expect(assertValidAccountId(VALID_ACCOUNT_ID)).toBe(VALID_ACCOUNT_ID);
  });

  it("rejects secret seeds without echoing the secret", () => {
    const secret = Keypair.random().secret();
    let caught: unknown;
    try {
      assertValidAccountId(secret, "PAY_TO");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toContain("PAY_TO");
    expect(message).toContain("[REDACTED]");
    expect(message).not.toContain(secret);
    expect(message).not.toContain(secret.slice(0, 8));
  });

  it("rejects contract IDs, bad checksums, empty strings, wrong types, and malformed IDs", () => {
    expect(() => assertValidAccountId(null)).toThrow(/received object/);
    expect(() => assertValidAccountId(VALID_CONTRACT_ID)).toThrow(/contract ID \(C\.\.\.\)/);
    expect(() => assertValidAccountId("")).toThrow(/non-empty/);
    expect(() => assertValidAccountId(corruptChecksum(VALID_ACCOUNT_ID))).toThrow(/CRC16/);
    expect(() => assertValidAccountId("bad-account")).toThrow(/starting with "G"/);
  });
});

describe("assertValidTxHash", () => {
  it("returns valid 64-hex tx hashes unchanged", () => {
    expect(assertValidTxHash(VALID_TX_HASH)).toBe(VALID_TX_HASH);
    expect(assertValidTxHash(VALID_TX_HASH_UPPER)).toBe(VALID_TX_HASH_UPPER);
  });

  it("rejects secret seeds without echoing the secret and rejects invalid hashes", () => {
    const secret = Keypair.random().secret();
    let caught: unknown;
    try {
      assertValidTxHash(secret, "settlement tx");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain("[REDACTED]");
    expect((caught as Error).message).not.toContain(secret);

    expect(() => assertValidTxHash(42)).toThrow(/received number/);
    expect(() => assertValidTxHash(`0x${VALID_TX_HASH}`)).toThrow(/64-character hexadecimal/);
  });
});
