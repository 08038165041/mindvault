import React, { useEffect, useRef } from "react";
import { useBuyResource } from "../hooks/useBuyResource.js";
import type { WalletAdapter } from "../lib/walletAdapter.js";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { useBuyResource, type BuyStatus } from "../hooks/useBuyResource.js";

interface BuyModalProps {
  resourceTitle: string;
  price: string;
  recipient: string;
  accessUrl: string;
  /** Connected wallet address, or null when disconnected. */
  walletAddress: string | null;
  /** Optional connected wallet adapter (defaults to active adapter / Freighter). */
  walletAdapter?: WalletAdapter | null;
  onClose: () => void;
  /** Copy-URL fallback so buyers can still pay via another x402 client. */
  onCopyUrl: (url: string) => void;
}

const PHASE_COPY: Record<Extract<BuyStatus, "requesting_402" | "awaiting_signature" | "settling">, string> = {
  requesting_402: "Requesting x402 payment challenge…",
  awaiting_signature: "Approve the USDC authorization in Freighter…",
  settling: "Submitting payment and waiting for Stellar settlement…",
};

/**
 * One-click x402 purchase dialog (issues #219, #369). Confirms price and
 * recipient, runs the guarded state-machine payment flow with Freighter, and
 * surfaces clear recovery instructions if closed mid-settlement.
 */
export function BuyModal({
  resourceTitle,
  price,
  recipient,
  accessUrl,
  walletAddress,
  walletAdapter,
  onClose,
  onCopyUrl,
}: BuyModalProps) {
  const { status, result, error, buy, reset } = useBuyResource(walletAddress, walletAdapter);
  const { status, isInFlight, result, error, abortedMidSettlement, buy, abort, reset } =
    useBuyResource(walletAddress);
  const [showMidSettlementWarning, setShowMidSettlementWarning] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    previousFocusRef.current = document.activeElement as HTMLElement;
    dialogRef.current?.focus();
    return () => previousFocusRef.current?.focus();
  }, []);

  // Clear mid-settlement confirmation prompt whenever settlement finishes or resets.
  useEffect(() => {
    if (status !== "settling") {
      setShowMidSettlementWarning(false);
    }
  }, [status]);

  // Guard close attempts: block while requesting/signing; warn with recovery instructions mid-settlement.
  const handleClose = useCallback(() => {
    if (status === "requesting_402" || status === "awaiting_signature") return;
    if (status === "settling") {
      setShowMidSettlementWarning(true);
      return;
    }
    reset();
    onClose();
  }, [status, reset, onClose]);

  const handleForceCloseMidSettlement = useCallback(() => {
    setShowMidSettlementWarning(false);
    abort();
    onClose();
  }, [abort, onClose]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      handleClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [handleClose]);

  const closeDisabled = status === "requesting_402" || status === "awaiting_signature";
  const inFlightCopy =
    status === "requesting_402" || status === "awaiting_signature" || status === "settling"
      ? PHASE_COPY[status]
      : null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) handleClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="buy-title"
        tabIndex={-1}
        className="w-full max-w-md rounded-2xl bg-white p-6 shadow-xl outline-none dark:bg-gray-800"
      >
        <div className="mb-4 flex items-center justify-between">
          <h2 id="buy-title" className="text-lg font-semibold text-gray-900 dark:text-gray-100">
            Buy resource
          </h2>
          <button
            onClick={handleClose}
            aria-label="Close"
            disabled={closeDisabled}
            className="rounded-full p-1.5 text-gray-400 hover:bg-gray-100 hover:text-gray-600 disabled:cursor-not-allowed disabled:opacity-50 dark:hover:bg-gray-700"
          >
            ✕
          </button>
        </div>

        {/* ── Confirm / In-flight ─────────────────────────────────────────── */}
        {(status === "idle" || isInFlight) && (
          <div className="space-y-4">
            <p className="text-sm text-gray-600 dark:text-gray-300">{resourceTitle}</p>
            <dl className="space-y-2 rounded-lg bg-gray-50 p-4 text-sm dark:bg-gray-900">
              <div className="flex justify-between">
                <dt className="text-gray-500 dark:text-gray-400">Price</dt>
                <dd className="font-medium text-indigo-600 dark:text-indigo-400">{price} USDC</dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-gray-500 dark:text-gray-400">Pays to</dt>
                <dd
                  className="truncate font-mono text-xs text-gray-700 dark:text-gray-300"
                  title={recipient}
                >
                  {recipient}
                </dd>
              </div>
            </dl>

            {!walletAddress && (
              <p className="text-sm text-amber-600 dark:text-amber-400">
                Connect your Stellar wallet to pay, or use Copy URL below.
              </p>
            )}

            {status === "paying" ? (
              <div
                role="status"
                aria-busy="true"
                className="flex items-center gap-3 text-sm text-gray-600 dark:text-gray-300"
              >
                <span className="h-5 w-5 animate-spin rounded-full border-2 border-indigo-600 border-t-transparent" />
                Approve in {walletAdapter?.name ?? "your wallet"} and wait for settlement…
            {inFlightCopy ? (
              <div className="space-y-3">
                <div
                  role="status"
                  aria-busy="true"
                  data-phase={status}
                  className="flex items-center gap-3 text-sm text-gray-600 dark:text-gray-300"
                >
                  <span className="h-5 w-5 shrink-0 animate-spin rounded-full border-2 border-indigo-600 border-t-transparent" />
                  <span>{inFlightCopy}</span>
                </div>

                {(status === "requesting_402" || status === "awaiting_signature") && (
                  <button
                    type="button"
                    onClick={abort}
                    className="w-full rounded-lg border border-gray-300 px-4 py-2 text-xs font-medium text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-700"
                  >
                    Cancel purchase
                  </button>
                )}

                {status === "settling" && showMidSettlementWarning && (
                  <div
                    role="alert"
                    className="space-y-3 rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-700 dark:bg-amber-950/60 dark:text-amber-200"
                  >
                    <p className="font-semibold">Settlement is already in progress</p>
                    <p>
                      Closing this dialog will not reverse a signed USDC authorization. If you leave
                      now, check your <strong>Purchases</strong> dashboard or{" "}
                      <strong>Stellar Explorer</strong> before retrying so you do not pay twice.
                    </p>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={() => setShowMidSettlementWarning(false)}
                        className="flex-1 rounded-md bg-amber-600 px-3 py-1.5 font-medium text-white hover:bg-amber-700"
                      >
                        Keep waiting
                      </button>
                      <button
                        type="button"
                        onClick={handleForceCloseMidSettlement}
                        className="flex-1 rounded-md border border-amber-400 px-3 py-1.5 font-medium text-amber-900 hover:bg-amber-100 dark:border-amber-600 dark:text-amber-200 dark:hover:bg-amber-900/50"
                      >
                        Close anyway
                      </button>
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <button
                type="button"
                onClick={() => void buy(accessUrl)}
                disabled={!walletAddress || isInFlight}
                className="w-full rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
              >
                Pay {price} USDC
              </button>
            )}
          </div>
        )}

        {/* ── Settled (Success) ───────────────────────────────────────────── */}
        {status === "settled" && result && (
          <div className="space-y-4">
            <div className="flex items-center gap-2 text-sm font-medium text-green-700 dark:text-green-400">
              <span className="flex h-7 w-7 items-center justify-center rounded-full bg-green-100 text-green-600 dark:bg-green-900/50">
                ✓
              </span>
              Payment successful
            </div>

            {result.url && (
              <a
                href={result.url}
                target="_blank"
                rel="noopener noreferrer"
                className="block break-all rounded-lg bg-indigo-50 px-3 py-2 text-sm font-medium text-indigo-700 hover:bg-indigo-100 dark:bg-indigo-900/40 dark:text-indigo-300"
              >
                Open resource ↗
              </a>
            )}

            {result.download && (
              <a
                href={result.download.objectUrl}
                download={result.download.filename}
                className="block rounded-lg bg-indigo-50 px-3 py-2 text-sm font-medium text-indigo-700 hover:bg-indigo-100 dark:bg-indigo-900/40 dark:text-indigo-300"
              >
                Download {result.download.filename}
              </a>
            )}

            {result.explorerUrl ? (
              <a
                href={result.explorerUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-sm text-indigo-600 hover:text-indigo-700 dark:text-indigo-400"
              >
                View transaction on Stellar Explorer ↗
              </a>
            ) : (
              <p className="text-xs text-gray-400 dark:text-gray-500">
                Settlement confirmed. Transaction hash unavailable for this payment.
              </p>
            )}
          </div>
        )}

        {/* ── Failed (Error) ──────────────────────────────────────────────── */}
        {status === "failed" && (
          <div className="space-y-4">
            <div
              role="alert"
              className="flex items-start gap-2 text-sm text-red-700 dark:text-red-400"
            >
              <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-red-100 text-red-600 dark:bg-red-900/50">
                ✕
              </span>
              <p>{error}</p>
            </div>

            {abortedMidSettlement && (
              <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-700 dark:bg-amber-950/60 dark:text-amber-200">
                <strong>Recovery guidance:</strong> Open the <strong>Purchases</strong> tab or check
                your wallet history on Stellar Explorer first. Only retry if no USDC settlement
                appears.
              </div>
            )}

            <button
              type="button"
              onClick={() => void buy(accessUrl)}
              disabled={!walletAddress || isInFlight}
              className="w-full rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Try again
            </button>
          </div>
        )}

        {/* ── Copy URL fallback (always available) ─────────────────────────── */}
        <div className="mt-4 border-t border-gray-200 pt-4 dark:border-gray-700">
          <button
            type="button"
            onClick={() => onCopyUrl(accessUrl)}
            className="w-full rounded-lg px-4 py-2 text-sm font-medium text-gray-600 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700"
          >
            Copy access URL instead
          </button>
        </div>
      </div>
    </div>
  );
}
