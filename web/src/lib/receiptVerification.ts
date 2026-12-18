import type { PaymentReceipt } from "../api/payments.js";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const ED25519_PUBLIC_KEY_VERSION_BYTE = 6 << 3; // 'G'

function crc16Xmodem(data: Uint8Array): number {
  let crc = 0x0000;
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i] << 8;
    for (let j = 0; j < 8; j++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

function decodeBase32(input: string): Uint8Array | null {
  if (!input || input.length % 8 !== 0) return null;
  const output: number[] = [];
  let buffer = 0;
  let bitsLeft = 0;

  for (let i = 0; i < input.length; i++) {
    const val = BASE32_ALPHABET.indexOf(input[i]);
    if (val === -1) return null;
    buffer = (buffer << 5) | val;
    bitsLeft += 5;
    if (bitsLeft >= 8) {
      bitsLeft -= 8;
      output.push((buffer >> bitsLeft) & 0xff);
    }
  }

  if (bitsLeft > 0 && (buffer & ((1 << bitsLeft) - 1)) !== 0) {
    return null;
  }

  return new Uint8Array(output);
}

/**
 * Decodes and validates a Stellar Ed25519 public key (StrKey `G...` address),
 * verifying its version byte and CRC16-XModem checksum offline.
 */
export function decodeStellarPublicKey(address: string): Uint8Array | null {
  if (typeof address !== "string" || address.length !== 56 || !address.startsWith("G")) {
    return null;
  }
  const decoded = decodeBase32(address);
  if (!decoded || decoded.length !== 35) return null;
  if (decoded[0] !== ED25519_PUBLIC_KEY_VERSION_BYTE) return null;

  const payload = decoded.subarray(0, 33);
  const expectedCrc = crc16Xmodem(payload);
  const actualCrc = decoded[33] | (decoded[34] << 8);
  if (expectedCrc !== actualCrc) return null;

  return decoded.subarray(1, 33);
}

export function isValidStellarAddress(address: string): boolean {
  return decodeStellarPublicKey(address) !== null;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function decodeSignatureBytes(signature: string): Uint8Array | null {
  const trimmed = signature.trim();
  if (!trimmed) return null;

  // 64-byte Ed25519 signature encoded as 128 hex characters
  if (/^[0-9a-fA-F]{128}$/.test(trimmed)) {
    const bytes = new Uint8Array(64);
    for (let i = 0; i < 64; i++) {
      bytes[i] = parseInt(trimmed.slice(i * 2, i * 2 + 2), 16);
    }
    return bytes;
  }

  // Standard or URL-safe Base64
  try {
    const normalized = trimmed.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
    const binary = atob(padded);
    if (binary.length !== 64) return null;
    const bytes = new Uint8Array(64);
    for (let i = 0; i < 64; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

/**
 * Produces the deterministic canonical JSON payload for a payment receipt.
 */
export function canonicalReceiptPayload(receipt: PaymentReceipt): string {
  return JSON.stringify({
    id: receipt.id,
    resourceId: receipt.resourceId,
    amount: receipt.amount,
    payerAddress: receipt.payerAddress,
    recipientAddress: receipt.recipientAddress,
    paidAt: receipt.paidAt,
    txHash: receipt.txHash ?? null,
  });
}

/**
 * Computes the lowercase hex SHA-256 digest of the canonical receipt payload.
 */
export async function computeReceiptHash(receipt: PaymentReceipt): Promise<string> {
  const payload = canonicalReceiptPayload(receipt);
  const bytes = new TextEncoder().encode(payload);

  if (globalThis.crypto?.subtle) {
    const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
    return bytesToHex(new Uint8Array(digest));
  }

  throw new Error("Web Crypto API is unavailable for SHA-256 hashing");
}

async function verifyEd25519Signature(
  publicKeyStr: string,
  publicKeyBytes: Uint8Array,
  messageBytes: Uint8Array,
  signatureBytes: Uint8Array,
): Promise<boolean> {
  if (globalThis.crypto?.subtle) {
    try {
      const key = await globalThis.crypto.subtle.importKey(
        "raw",
        publicKeyBytes as BufferSource,
        { name: "Ed25519" },
        false,
        ["verify"],
      );
      return await globalThis.crypto.subtle.verify(
        "Ed25519",
        key,
        signatureBytes as BufferSource,
        messageBytes as BufferSource,
      );
    } catch {
      // Fallback to Stellar SDK Keypair.verify if Web Crypto Ed25519 is unsupported.
    }
  }

  const { Keypair } = await import("@stellar/stellar-sdk");
  const kp = Keypair.fromPublicKey(publicKeyStr);
  const maybeBuffer = (
    globalThis as unknown as { Buffer?: { from: (bytes: Uint8Array) => Uint8Array } }
  ).Buffer;
  const msgArg = maybeBuffer ? maybeBuffer.from(messageBytes) : messageBytes;
  const sigArg = maybeBuffer ? maybeBuffer.from(signatureBytes) : signatureBytes;
  return kp.verify(msgArg as never, sigArg as never);
}

export type ReceiptVerificationStatus = "verified" | "unsigned" | "tampered" | "invalid";

export interface ReceiptVerificationCheck {
  label: string;
  passed: boolean | null;
  detail: string;
}

export interface ReceiptVerificationResult {
  status: ReceiptVerificationStatus;
  computedHash: string;
  addressesValid: boolean;
  hashMatches: boolean | null;
  signatureValid: boolean | null;
  summary: string;
  checks: ReceiptVerificationCheck[];
}

/**
 * Performs offline cryptographic & structural verification of a purchase receipt:
 * 1. Computes canonical SHA-256 receipt fingerprint and compares against `payloadHash` if present.
 * 2. Validates payer and recipient Stellar Ed25519 StrKey checksums.
 * 3. Verifies Ed25519 signature against `signerPublicKey` when present.
 */
export async function verifyReceiptOffline(
  receipt: PaymentReceipt,
): Promise<ReceiptVerificationResult> {
  const checks: ReceiptVerificationCheck[] = [];
  const payload = canonicalReceiptPayload(receipt);
  const messageBytes = new TextEncoder().encode(payload);
  const computedHash = await computeReceiptHash(receipt);

  // 1. Canonical payload hash check
  let hashMatches: boolean | null = null;
  if (receipt.payloadHash) {
    hashMatches = receipt.payloadHash.trim().toLowerCase() === computedHash;
    checks.push({
      label: "Payload SHA-256 integrity",
      passed: hashMatches,
      detail: hashMatches
        ? "Canonical receipt digest matches recorded payload hash."
        : "Computed SHA-256 digest does not match recorded payload hash.",
    });
  } else {
    checks.push({
      label: "Payload SHA-256 fingerprint",
      passed: true,
      detail: "Deterministic canonical receipt hash computed offline.",
    });
  }

  // 2. Stellar address StrKey checksums
  const payerValid = isValidStellarAddress(receipt.payerAddress);
  const recipientValid = isValidStellarAddress(receipt.recipientAddress);
  const addressesValid = payerValid && recipientValid;
  checks.push({
    label: "Stellar StrKey addresses",
    passed: addressesValid,
    detail: addressesValid
      ? "Payer and recipient pass Stellar Ed25519 StrKey checksum validation."
      : `Invalid Stellar address checksum (${!payerValid ? "payer" : ""}${!payerValid && !recipientValid ? " & " : ""}${!recipientValid ? "recipient" : ""}).`,
  });

  // 3. Ed25519 cryptographic signature check
  let signatureValid: boolean | null = null;
  let signatureMalformed = false;

  if (receipt.signature) {
    const pubKeyBytes = receipt.signerPublicKey
      ? decodeStellarPublicKey(receipt.signerPublicKey)
      : null;
    const sigBytes = decodeSignatureBytes(receipt.signature);

    if (!pubKeyBytes || !sigBytes || !receipt.signerPublicKey) {
      signatureMalformed = true;
      signatureValid = false;
      checks.push({
        label: "Ed25519 receipt signature",
        passed: false,
        detail: "Signature or signer public key is missing or malformed.",
      });
    } else {
      try {
        signatureValid = await verifyEd25519Signature(
          receipt.signerPublicKey,
          pubKeyBytes,
          messageBytes,
          sigBytes,
        );
        checks.push({
          label: "Ed25519 receipt signature",
          passed: signatureValid,
          detail: signatureValid
            ? "Cryptographic Ed25519 signature verified offline against signer public key."
            : "Ed25519 signature does not match receipt payload or signer key.",
        });
      } catch {
        signatureValid = false;
        checks.push({
          label: "Ed25519 receipt signature",
          passed: false,
          detail: "Failed to verify Ed25519 signature.",
        });
      }
    }
  } else {
    checks.push({
      label: "Ed25519 receipt signature",
      passed: null,
      detail: "No cryptographic signature attached to this receipt.",
    });
  }

  let status: ReceiptVerificationStatus;
  let summary: string;

  if (hashMatches === false || (signatureValid === false && !signatureMalformed)) {
    status = "tampered";
    summary =
      "Cryptographic verification failed — receipt data may have been modified or signed by another key.";
  } else if (signatureMalformed || !addressesValid) {
    status = "invalid";
    summary = "Receipt failed structural validation (invalid Stellar address or malformed signature).";
  } else if (signatureValid === true) {
    status = "verified";
    summary = "Receipt authenticity verified offline via Ed25519 signature and SHA-256 digest.";
  } else {
    status = "unsigned";
    summary =
      "Receipt addresses and canonical SHA-256 fingerprint are valid, but no Ed25519 signature is attached.";
  }

  return {
    status,
    computedHash,
    addressesValid,
    hashMatches,
    signatureValid,
    summary,
    checks,
  };
}
