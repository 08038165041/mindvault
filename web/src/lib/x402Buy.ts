/// <reference path="../types/freighter.d.ts" />
/**
 * In-browser x402 purchase flow (issues #219, #368).
 *
 * Wraps `fetch` with the x402 client so a `GET /resources/:id` that returns 402
 * is automatically retried with a wallet-signed USDC payment. The wallet never
 * exposes its secret key — instead we build a SEP-43 `ClientStellarSigner`
 * backed by any `WalletAdapter` (Freighter, xBull, Albedo, LOBSTR, or Stellar
 * Wallets Kit) implementing `signAuthEntry` and `signTransaction`.
 * In-browser x402 purchase flow (issues #219, #369).
 *
 * Wraps `fetch` with the x402 client so a `GET /resources/:id` that returns 402
 * is automatically retried with a Freighter-signed USDC payment. The wallet
 * never exposes its secret key — instead we build a SEP-43 `ClientStellarSigner`
 * that delegates auth-entry / transaction signing to the Freighter extension
 * while verifying network + wallet state right before each signing call.
 *
 * @see docs/x402-browser-payment-walkthrough.md
 */
import { decodePaymentResponseHeader, wrapFetchWithPayment, x402Client } from "@x402/fetch";
import type { Network } from "@x402/fetch";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import type { ClientStellarSigner } from "@x402/stellar";
import { networks, type NetworkPreset } from "@mindvault/registry-client";
import { explorerTxUrl } from "./stellarExplorer.js";
import {
  createFreighterAdapter,
  getActiveWalletAdapter,
  type WalletAdapter,
} from "./walletAdapter.js";

export type PurchasePhase =
  | "idle"
  | "requesting_402"
  | "awaiting_signature"
  | "settling"
  | "settled"
  | "failed";

export function isPurchaseInFlight(phase: PurchasePhase): boolean {
  return (
    phase === "requesting_402" ||
    phase === "awaiting_signature" ||
    phase === "settling"
  );
}

export type PurchaseErrorCode =
  | "NETWORK_MISMATCH"
  | "WALLET_MISMATCH"
  | "ABORTED"
  | "SIGNING_FAILED"
  | "PAYMENT_FAILED";

/** Resolve the deployment network the web app targets (defaults to testnet). */
function resolveNetworkPreset(): NetworkPreset {
  const raw = (import.meta.env.VITE_STELLAR_NETWORK as string | undefined)?.trim().toLowerCase();
  if (raw === "public" || raw === "mainnet" || raw === "pubnet") return networks.mainnet;
  return networks.testnet;
}

/**
 * Build a SEP-43 `ClientStellarSigner` backed by any `WalletAdapter`.
 * Both signing methods default to the app's configured network passphrase
 * when the x402 scheme doesn't pass one, and surface the wallet's own error
 * messages (rejected signature, locked/unavailable wallet) rather than
 * swallowing them.
function networkLabel(passphrase: string): string {
  if (passphrase.includes("Test")) return "Stellar Testnet";
  if (passphrase.includes("Public")) return "Stellar Mainnet";
  return passphrase;
}

/** Turn a Freighter error object into a readable, actionable message. */
function freighterErrorMessage(error: unknown, fallback: string): string {
  if (error && typeof error === "object" && "message" in error) {
    const message = String((error as { message: unknown }).message ?? "").trim();
    if (message) return message;
  }
  return fallback;
}

function isAbortError(err: unknown): boolean {
  if (err instanceof PurchaseError && err.code === "ABORTED") return true;
  if (err instanceof DOMException && err.name === "AbortError") return true;
  if (err instanceof Error && err.name === "AbortError") return true;
  return false;
}

/** A purchase failure carrying the HTTP status and machine-readable code so the UI can be specific. */
export class PurchaseError extends Error {
  readonly status?: number;
  readonly code?: PurchaseErrorCode;
  constructor(message: string, status?: number, code?: PurchaseErrorCode) {
    super(message);
    this.name = "PurchaseError";
    this.status = status;
    this.code = code;
  }
}

/**
 * Verifies Freighter's active network and connected wallet address immediately
 * before invoking `signAuthEntry` or `signTransaction` so mid-flight network or
 * account switches abort cleanly before signing.
 */
export async function verifyFreighterStateBeforeSign(
  expectedAddress: string,
  expectedPassphrase: string,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    throw new PurchaseError("Purchase was cancelled before signing.", undefined, "ABORTED");
  }

  const freighter = await import("@stellar/freighter-api");

  if (typeof freighter.getNetworkDetails === "function") {
    const netRes = await freighter.getNetworkDetails();
    if (signal?.aborted) {
      throw new PurchaseError("Purchase was cancelled before signing.", undefined, "ABORTED");
    }
    if (!netRes || !("error" in netRes && netRes.error)) {
      const actualPassphrase =
        (netRes as { networkPassphrase?: string; result?: { networkPassphrase?: string } })
          ?.networkPassphrase ??
        (netRes as { result?: { networkPassphrase?: string } })?.result?.networkPassphrase;
      if (actualPassphrase && actualPassphrase !== expectedPassphrase) {
        const actualName = networkLabel(actualPassphrase);
        const expectedName = networkLabel(expectedPassphrase);
        throw new PurchaseError(
          `Network mismatch: Freighter is connected to ${actualName}, but this app requires ${expectedName}. Switch Freighter to ${expectedName} before signing.`,
          undefined,
          "NETWORK_MISMATCH",
        );
      }
    }
  }

  if (typeof freighter.getAddress === "function") {
    const addrRes = await freighter.getAddress();
    if (signal?.aborted) {
      throw new PurchaseError("Purchase was cancelled before signing.", undefined, "ABORTED");
    }
    if (!addrRes || !("error" in addrRes && addrRes.error)) {
      const activeAddress =
        (addrRes as { address?: string; result?: { address?: string } })?.address ??
        (addrRes as { result?: { address?: string } })?.result?.address;
      if (activeAddress && activeAddress !== expectedAddress) {
        throw new PurchaseError(
          "Wallet account changed before signing. Switch back to your original Freighter account or restart the purchase.",
          undefined,
          "WALLET_MISMATCH",
        );
      }
    }
  }
}

export interface FreighterSignerOptions {
  signal?: AbortSignal;
  onPhaseChange?: (phase: PurchasePhase) => void;
  verifyBeforeSign?: (address: string, passphrase: string, signal?: AbortSignal) => Promise<void>;
}

/**
 * Build a SEP-43 client signer backed by Freighter. Re-verifies Freighter's
 * active network and wallet address immediately before invoking `signAuthEntry`
 * or `signTransaction`, emits state machine transitions, and honors abort signals.
 */
export function createWalletAdapterSigner(
  adapter: Pick<WalletAdapter, "signAuthEntry" | "signTransaction">,
  address: string,
  networkPassphrase: string,
  signerOpts: FreighterSignerOptions = {},
): ClientStellarSigner {
  const { signal, onPhaseChange, verifyBeforeSign = verifyFreighterStateBeforeSign } = signerOpts;

  return {
    address,
    signAuthEntry: async (authEntry, opts) => {
      const res = await adapter.signAuthEntry(authEntry, {
        networkPassphrase: opts?.networkPassphrase ?? networkPassphrase,
        address: opts?.address ?? address,
      });
      if (!res.signedAuthEntry) {
        throw new Error("Wallet returned no signed authorization entry.");
      }
      return {
        signedAuthEntry: res.signedAuthEntry,
        signerAddress: res.signerAddress ?? address,
      };
    },
    signTransaction: async (xdr, opts) => {
      const res = await adapter.signTransaction(xdr, {
        networkPassphrase: opts?.networkPassphrase ?? networkPassphrase,
        address: opts?.address ?? address,
      });
      if (!res.signedTxXdr) {
        throw new Error("Wallet returned no signed transaction.");
      }
      return {
        signedTxXdr: res.signedTxXdr,
        signerAddress: res.signerAddress ?? address,
      };
      const targetPassphrase = opts?.networkPassphrase ?? networkPassphrase;
      const targetAddress = opts?.address ?? address;

      await verifyBeforeSign(targetAddress, targetPassphrase, signal);
      if (signal?.aborted) {
        throw new PurchaseError("Purchase was cancelled before signing.", undefined, "ABORTED");
      }

      onPhaseChange?.("awaiting_signature");

      // Dynamically imported to match the codebase convention and keep the
      // Freighter bundle out of the main chunk.
      const { signAuthEntry } = await import("@stellar/freighter-api");
      const res = await signAuthEntry(authEntry, {
        networkPassphrase: targetPassphrase,
        address: targetAddress,
      });

      if (signal?.aborted) {
        throw new PurchaseError("Purchase was cancelled during signing.", undefined, "ABORTED");
      }
      if (res.error) {
        throw new PurchaseError(
          freighterErrorMessage(res.error, "Failed to sign payment."),
          undefined,
          "SIGNING_FAILED",
        );
      }
      if (res.signedAuthEntry == null) {
        throw new PurchaseError(
          "Freighter returned no signed authorization entry.",
          undefined,
          "SIGNING_FAILED",
        );
      }

      onPhaseChange?.("settling");
      return { signedAuthEntry: res.signedAuthEntry, signerAddress: res.signerAddress };
    },
    signTransaction: async (xdr, opts) => {
      const targetPassphrase = opts?.networkPassphrase ?? networkPassphrase;
      const targetAddress = opts?.address ?? address;

      await verifyBeforeSign(targetAddress, targetPassphrase, signal);
      if (signal?.aborted) {
        throw new PurchaseError("Purchase was cancelled before signing.", undefined, "ABORTED");
      }

      onPhaseChange?.("awaiting_signature");

      const { signTransaction } = await import("@stellar/freighter-api");
      const res = await signTransaction(xdr, {
        networkPassphrase: targetPassphrase,
        address: targetAddress,
      });

      if (signal?.aborted) {
        throw new PurchaseError("Purchase was cancelled during signing.", undefined, "ABORTED");
      }
      if (res.error) {
        throw new PurchaseError(
          freighterErrorMessage(res.error, "Failed to sign transaction."),
          undefined,
          "SIGNING_FAILED",
        );
      }

      onPhaseChange?.("settling");
      return { signedTxXdr: res.signedTxXdr, signerAddress: res.signerAddress };
    },
  };
}

/**
 * Backwards-compatible alias that creates a Freighter-backed SEP-43 signer.
 */
export function createFreighterSigner(
  address: string,
  networkPassphrase: string,
): ClientStellarSigner {
  return createWalletAdapterSigner(createFreighterAdapter(), address, networkPassphrase);
}

/** A receipt returned by a paid link resource. */
export interface PurchaseReceipt {
  paymentId?: string;
  amount?: string;
  currency?: string;
  paidTo?: string;
  paidAt?: string;
}

export interface PurchaseResult {
  /** External URL for link resources, when the resource is a link. */
  url?: string;
  /** Receipt details echoed by the server (link resources). */
  receipt?: PurchaseReceipt;
  /** Object URL + filename for file resources the buyer can download. */
  download?: { objectUrl: string; filename: string };
  /** On-chain settlement tx hash, when the facilitator reported one. */
  txHash?: string;
  /** Stellar Explorer link for `txHash`, when available. */
  explorerUrl?: string;
}

export interface PurchaseResourceOptions {
  signal?: AbortSignal;
  onPhaseChange?: (phase: PurchasePhase) => void;
}

/** The network passphrase the purchase flow expects the wallet to be on. */
export function expectedNetworkPassphrase(): string {
  return resolveNetworkPreset().networkPassphrase;
}

/** Map common purchase failures to actionable guidance. */
function describeFailure(status: number, detail?: string): string {
  if (status === 402) {
    return (
      detail ??
      "Payment was not accepted. The authorization may have expired or your USDC balance is too low — refresh and try again."
    );
  }
  if (status === 409) {
    return detail ?? "The resource price changed on-chain. Reload the catalog and try again.";
  }
  if (status === 503) {
    return detail ?? "The price could not be verified on-chain right now. Try again in a moment.";
  }
  return detail ?? `Purchase failed (HTTP ${status}).`;
}

function filenameFromDisposition(disposition: string | null, fallback: string): string {
  if (!disposition) return fallback;
  const match = /filename="?([^"]+)"?/.exec(disposition);
  return match?.[1] ?? fallback;
}

/**
 * Buy a resource through the x402 paywall using any connected `WalletAdapter`
 * (defaults to the active connected adapter or Freighter for backwards compatibility).
 *
 * @param accessUrl - The resource's paywalled `accessUrl` (`GET /resources/:id`).
 * @param address - The connected wallet's public key (the payer).
 * @param adapter - Optional `WalletAdapter` implementing `signAuthEntry` and `signTransaction`.
 * @param options - Optional AbortSignal and phase transition callback.
 * @returns The delivered content plus, when available, the settlement tx hash.
 * @throws {PurchaseError} On payment, network, wallet mismatch, abort, or delivery failure.
 */
export async function purchaseResource(
  accessUrl: string,
  address: string,
  adapter?: Pick<WalletAdapter, "signAuthEntry" | "signTransaction">,
  options: PurchaseResourceOptions = {},
): Promise<PurchaseResult> {
  const { signal, onPhaseChange } = options;

  if (signal?.aborted) {
    throw new PurchaseError("Purchase was cancelled.", undefined, "ABORTED");
  }

  onPhaseChange?.("requesting_402");

  const preset = resolveNetworkPreset();
  const resolvedAdapter = adapter ?? getActiveWalletAdapter() ?? createFreighterAdapter();
  const signer = createWalletAdapterSigner(resolvedAdapter, address, preset.networkPassphrase);
  const signer = createFreighterSigner(address, preset.networkPassphrase, {
    signal,
    onPhaseChange,
  });
  const client = new x402Client().register(
    preset.x402Network as Network,
    new ExactStellarScheme(signer),
  );
  const paidFetch = wrapFetchWithPayment(fetch, client);

  let res: Response;
  try {
    res = await paidFetch(accessUrl, {
      headers: { Accept: "application/json" },
      signal,
    });
  } catch (err) {
    if (err instanceof PurchaseError) {
      throw err;
    }
    if (signal?.aborted || isAbortError(err)) {
      throw new PurchaseError("Purchase was cancelled.", undefined, "ABORTED");
    }
    // wrapFetchWithPayment throws on signing/build failures (rejected signature, etc.).
    throw new PurchaseError(
      err instanceof Error ? err.message : "Payment could not be completed.",
      undefined,
      "PAYMENT_FAILED",
    );
  }

  if (signal?.aborted) {
    throw new PurchaseError("Purchase was cancelled.", undefined, "ABORTED");
  }

  if (!res.ok) {
    let detail: string | undefined;
    try {
      detail = (await res.json())?.error;
    } catch {
      detail = undefined;
    }
    throw new PurchaseError(describeFailure(res.status, detail), res.status, "PAYMENT_FAILED");
  }

  // Best-effort settlement tx hash from the x402 response header.
  let txHash: string | undefined;
  const settleHeader = res.headers.get("x-payment-response");
  if (settleHeader) {
    try {
      const settle = decodePaymentResponseHeader(settleHeader);
      if (settle?.transaction) txHash = settle.transaction;
    } catch {
      // Header present but undecodable — purchase still succeeded; skip the link.
    }
  }
  const explorerUrl = txHash ? explorerTxUrl(txHash) : undefined;

  const contentType = res.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    const body = await res.json();
    if (signal?.aborted) {
      throw new PurchaseError("Purchase was cancelled.", undefined, "ABORTED");
    }
    onPhaseChange?.("settled");
    return { url: body?.url, receipt: body?.receipt, txHash, explorerUrl };
  }

  // File resource: hand back a downloadable object URL.
  const blob = await res.blob();
  if (signal?.aborted) {
    throw new PurchaseError("Purchase was cancelled.", undefined, "ABORTED");
  }
  const filename = filenameFromDisposition(
    res.headers.get("content-disposition"),
    accessUrl.split("/").pop() ?? "resource",
  );
  onPhaseChange?.("settled");
  return { download: { objectUrl: URL.createObjectURL(blob), filename }, txHash, explorerUrl };
}
