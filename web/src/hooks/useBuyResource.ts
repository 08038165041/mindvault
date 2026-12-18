import { useCallback, useEffect, useRef, useState } from "react";
import { checkNetwork } from "./useNetworkCheck.js";
import type { WalletAdapter } from "../lib/walletAdapter.js";
import {
  expectedNetworkPassphrase,
  isPurchaseInFlight,
  purchaseResource,
  PurchaseError,
  type PurchaseErrorCode,
  type PurchasePhase,
  type PurchaseResult,
} from "../lib/x402Buy.js";

export type BuyStatus = PurchasePhase;

export const VALID_BUY_TRANSITIONS: Record<BuyStatus, readonly BuyStatus[]> = {
  idle: ["requesting_402", "failed"],
  requesting_402: ["awaiting_signature", "settling", "settled", "failed", "idle"],
  awaiting_signature: ["settling", "failed", "idle"],
  settling: ["settled", "failed", "idle"],
  settled: ["idle", "requesting_402"],
  failed: ["idle", "requesting_402"],
};

export function canTransitionBuyStatus(from: BuyStatus, to: BuyStatus): boolean {
  if (from === to) return true;
  return VALID_BUY_TRANSITIONS[from].includes(to);
}

export interface BuyState {
  status: BuyStatus;
  isInFlight: boolean;
  result: PurchaseResult | null;
  error: string | null;
  errorCode: PurchaseErrorCode | null;
  lockedAddress: string | null;
  abortedMidSettlement: boolean;
  /** Start a purchase for the given paywalled access URL. */
  buy: (accessUrl: string) => Promise<void>;
  /** Cancel an in-flight purchase safely via AbortController. */
  abort: () => void;
  /** Reset back to the idle state (e.g. when the modal closes). */
  reset: () => void;
}

const MID_SETTLEMENT_ABORT_MESSAGE =
  "Checkout was interrupted while payment settlement was already in progress. Your signed USDC authorization may still settle on Stellar — check your Purchases dashboard or Stellar Explorer before retrying to avoid duplicate charges.";

/**
 * Drives a single x402 purchase with an explicit state machine:
 * `idle -> requesting_402 -> awaiting_signature -> settling -> settled | failed`
 *
 * Guards against rapid double-submits, mid-flight wallet switches, and
 * network mismatches, and attaches an AbortController for safe cancellation.
 *
 * @param address - The connected wallet address, or null when disconnected.
 */
export function useBuyResource(
  address: string | null,
  adapter?: WalletAdapter | null,
): BuyState {
  const [status, setStatus] = useState<BuyStatus>("idle");
  const [result, setResult] = useState<PurchaseResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<PurchaseErrorCode | null>(null);
  const [lockedAddress, setLockedAddress] = useState<string | null>(null);
  const [abortedMidSettlement, setAbortedMidSettlement] = useState(false);

  // Synchronous guards against rapid double-clicks and stale async updates.
  const inFlightRef = useRef(false);
  const statusRef = useRef<BuyStatus>("idle");
  const lockedAddressRef = useRef<string | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const resetRequestedRef = useRef(false);

  const transition = useCallback((next: BuyStatus) => {
    if (!canTransitionBuyStatus(statusRef.current, next)) {
      return;
    }
    statusRef.current = next;
    setStatus(next);
  }, []);

  const abort = useCallback(() => {
    if (!inFlightRef.current) return;
    const wasSettling = statusRef.current === "settling";
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    inFlightRef.current = false;
    lockedAddressRef.current = null;
    setLockedAddress(null);
    setAbortedMidSettlement(wasSettling);
    setErrorCode("ABORTED");
    setError(
      wasSettling
        ? MID_SETTLEMENT_ABORT_MESSAGE
        : "Purchase cancelled before settlement. No funds were charged — you can safely try again.",
    );
    transition("failed");
  }, [transition]);

  // Detect mid-flight wallet account change or disconnection.
  useEffect(() => {
    if (!inFlightRef.current || !lockedAddressRef.current) return;
    if (address === lockedAddressRef.current) return;

    const wasSettling = statusRef.current === "settling";
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    inFlightRef.current = false;
    lockedAddressRef.current = null;
    setLockedAddress(null);
    setAbortedMidSettlement(wasSettling);
    setErrorCode("WALLET_MISMATCH");
    setError(
      wasSettling
        ? "Wallet switched or disconnected mid-settlement. Your signed authorization may still settle on Stellar — check your Purchases dashboard or Stellar Explorer before retrying."
        : "Wallet account changed or disconnected during checkout. The pending authorization was aborted — verify your Freighter wallet and try again.",
    );
    transition("failed");
  }, [address, transition]);

  // Abort any in-flight request if the component unmounts.
  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
      inFlightRef.current = false;
    };
  }, []);

  const buy = useCallback(
    async (accessUrl: string) => {
      if (inFlightRef.current) return;

      if (!address) {
        setStatus("error");
        setError("Connect your Stellar wallet before buying.");
        setErrorCode("WALLET_MISMATCH");
        setError("Connect your Freighter wallet before buying.");
        setAbortedMidSettlement(false);
        transition("failed");
        return;
      }

      const controller = new AbortController();
      inFlightRef.current = true;
      resetRequestedRef.current = false;
      lockedAddressRef.current = address;
      abortControllerRef.current = controller;

      setLockedAddress(address);
      setError(null);
      setErrorCode(null);
      setResult(null);
      setAbortedMidSettlement(false);
      transition("requesting_402");

      try {
        // Preflight: a wrong active network produces a confusing facilitator
        // rejection mid-flow, so catch it before asking the user to sign.
        const mismatch = await checkNetwork(expectedNetworkPassphrase(), adapter);
        if (mismatch) throw new PurchaseError(mismatch);

        const purchase = await purchaseResource(accessUrl, address, adapter ?? undefined);
        // Preflight: catch wrong active network before initiating 402 + signing.
        const mismatch = await checkNetwork(expectedNetworkPassphrase());
        if (controller.signal.aborted) return;
        if (mismatch) {
          throw new PurchaseError(mismatch, undefined, "NETWORK_MISMATCH");
        }

        const purchase = await purchaseResource(accessUrl, address, {
          signal: controller.signal,
          onPhaseChange: (phase) => {
            if (controller.signal.aborted) return;
            transition(phase);
          },
        });

        if (controller.signal.aborted) return;
        setResult(purchase);
        transition("settled");
      } catch (err) {
        if (resetRequestedRef.current) return;
        if (controller.signal.aborted || (err instanceof PurchaseError && err.code === "ABORTED")) {
          // If abort() or wallet-switch effect already updated the state, don't overwrite it.
          if (statusRef.current !== "failed") {
            const wasSettling = statusRef.current === "settling";
            setAbortedMidSettlement(wasSettling);
            setErrorCode("ABORTED");
            setError(
              wasSettling
                ? MID_SETTLEMENT_ABORT_MESSAGE
                : "Purchase cancelled before settlement. No funds were charged — you can safely try again.",
            );
            transition("failed");
          }
          return;
        }

        setError(err instanceof Error ? err.message : "Purchase failed. Please try again.");
        setErrorCode(err instanceof PurchaseError ? (err.code ?? "PAYMENT_FAILED") : "PAYMENT_FAILED");
        setAbortedMidSettlement(false);
        transition("failed");
      } finally {
        if (abortControllerRef.current === controller) {
          inFlightRef.current = false;
          lockedAddressRef.current = null;
          abortControllerRef.current = null;
          setLockedAddress(null);
        }
      }
    },
    [address, adapter],
    [address, transition],
  );

  const reset = useCallback(() => {
    resetRequestedRef.current = true;
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    inFlightRef.current = false;
    lockedAddressRef.current = null;
    statusRef.current = "idle";
    setStatus("idle");
    setResult(null);
    setError(null);
    setErrorCode(null);
    setLockedAddress(null);
    setAbortedMidSettlement(false);
  }, []);

  return {
    status,
    isInFlight: isPurchaseInFlight(status),
    result,
    error,
    errorCode,
    lockedAddress,
    abortedMidSettlement,
    buy,
    abort,
    reset,
  };
}
