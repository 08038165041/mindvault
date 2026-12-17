import React, { useCallback, useEffect, useState } from "react";
import type { PaymentReceipt } from "../api/payments.js";
import { ExplorerLink } from "./ExplorerLink.js";
import { buildCsv, downloadTextFile } from "../lib/csvExport.js";
import {
  verifyReceiptOffline,
  type ReceiptVerificationResult,
  type ReceiptVerificationStatus,
} from "../lib/receiptVerification.js";

export interface ReceiptDetailDrawerProps {
  receipt: PaymentReceipt | null;
  onClose: () => void;
}

const BADGE_STYLES: Record<
  ReceiptVerificationStatus,
  { label: string; className: string; icon: string }
> = {
  verified: {
    label: "Cryptographically Verified",
    className:
      "border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300",
    icon: "✓",
  },
  unsigned: {
    label: "Unsigned Receipt (Integrity Checked)",
    className:
      "border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-300",
    icon: "!",
  },
  tampered: {
    label: "Verification Failed",
    className:
      "border-red-200 bg-red-50 text-red-800 dark:border-red-800 dark:bg-red-950/60 dark:text-red-300",
    icon: "✕",
  },
  invalid: {
    label: "Invalid Receipt Format",
    className:
      "border-red-200 bg-red-50 text-red-800 dark:border-red-800 dark:bg-red-950/60 dark:text-red-300",
    icon: "✕",
  },
};

export function ReceiptDetailDrawer({ receipt, onClose }: ReceiptDetailDrawerProps) {
  const [verification, setVerification] = useState<ReceiptVerificationResult | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [copiedField, setCopiedField] = useState<string | null>(null);

  const runVerification = useCallback(async (target: PaymentReceipt) => {
    setVerifying(true);
    try {
      const result = await verifyReceiptOffline(target);
      setVerification(result);
    } finally {
      setVerifying(false);
    }
  }, []);

  useEffect(() => {
    if (!receipt) {
      setVerification(null);
      return;
    }
    let cancelled = false;
    setVerifying(true);
    verifyReceiptOffline(receipt)
      .then((res) => {
        if (!cancelled) setVerification(res);
      })
      .finally(() => {
        if (!cancelled) setVerifying(false);
      });
    return () => {
      cancelled = true;
    };
  }, [receipt]);

  useEffect(() => {
    if (!receipt) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [receipt, onClose]);

  const handleCopy = async (label: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(label);
      setTimeout(() => setCopiedField((prev) => (prev === label ? null : prev)), 2000);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  };

  if (!receipt) return null;

  const currency = receipt.currency ?? "USDC";
  const badge = verification ? BADGE_STYLES[verification.status] : null;
  const formattedDate = new Date(receipt.paidAt).toLocaleString();

  const handleDownloadJson = () => {
    const payload = {
      receipt,
      offlineVerification: verification
        ? {
            status: verification.status,
            computedHash: verification.computedHash,
            addressesValid: verification.addressesValid,
            signatureValid: verification.signatureValid,
          }
        : null,
    };
    downloadTextFile(
      JSON.stringify(payload, null, 2),
      `mindvault-receipt-${receipt.id}.json`,
      "application/json;charset=utf-8",
    );
  };

  const handleDownloadCsv = () => {
    const csv = buildCsv(
      [
        "Receipt ID",
        "Resource ID",
        "Amount",
        "Currency",
        "Payer Address",
        "Recipient Address",
        "Paid At",
        "Transaction Hash",
        "Verification Status",
        "SHA-256 Digest",
      ],
      [
        [
          receipt.id,
          receipt.resourceId,
          receipt.amount,
          currency,
          receipt.payerAddress,
          receipt.recipientAddress,
          receipt.paidAt,
          receipt.txHash ?? "",
          verification?.status ?? "pending",
          verification?.computedHash ?? "",
        ],
      ],
    );
    downloadTextFile(csv, `mindvault-receipt-${receipt.id}.csv`, "text/csv;charset=utf-8");
  };

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-black/40"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside
        role="dialog"
        aria-modal="true"
        aria-labelledby="receipt-drawer-title"
        className="flex h-full w-full max-w-lg flex-col overflow-y-auto bg-white p-6 shadow-2xl dark:bg-gray-800"
      >
        <div className="flex items-start justify-between gap-4 border-b border-gray-200 pb-4 dark:border-gray-700">
          <div>
            <h3
              id="receipt-drawer-title"
              className="text-lg font-semibold text-gray-900 dark:text-gray-100"
            >
              Payment Receipt
            </h3>
            <p className="mt-0.5 font-mono text-xs text-gray-500 dark:text-gray-400">
              {receipt.id}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close receipt drawer"
            className="rounded-lg p-1.5 text-gray-400 hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-700"
          >
            ✕
          </button>
        </div>

        {/* ── Offline Verification Status Badge ─────────────────────────── */}
        <section className="mt-4" aria-label="Cryptographic verification">
          {verifying && !verification ? (
            <div
              role="status"
              className="rounded-lg border border-gray-200 bg-gray-50 p-3 text-sm text-gray-600 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-300"
            >
              Verifying receipt offline…
            </div>
          ) : (
            verification &&
            badge && (
              <div className={`rounded-lg border p-3.5 text-sm ${badge.className}`}>
                <div className="flex items-center justify-between gap-2">
                  <span
                    data-testid="verification-badge"
                    data-status={verification.status}
                    className="inline-flex items-center gap-1.5 font-semibold"
                  >
                    <span aria-hidden="true">{badge.icon}</span>
                    {badge.label}
                  </span>
                  <button
                    type="button"
                    onClick={() => void runVerification(receipt)}
                    disabled={verifying}
                    className="rounded-md border border-current/30 px-2 py-0.5 text-xs font-medium hover:bg-black/5 disabled:opacity-50"
                  >
                    {verifying ? "Checking…" : "Re-verify offline"}
                  </button>
                </div>
                <p className="mt-1.5 text-xs opacity-90">{verification.summary}</p>
                <ul className="mt-3 space-y-1.5 border-t border-current/15 pt-2.5 text-xs">
                  {verification.checks.map((check) => (
                    <li key={check.label} className="flex items-start gap-2">
                      <span aria-hidden="true" className="font-bold">
                        {check.passed === true ? "✓" : check.passed === false ? "✕" : "•"}
                      </span>
                      <div>
                        <span className="font-medium">{check.label}:</span>{" "}
                        <span className="opacity-90">{check.detail}</span>
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            )
          )}
        </section>

        {/* ── Receipt Details ───────────────────────────────────────────── */}
        <dl className="mt-5 space-y-3 text-sm">
          <div className="flex items-center justify-between rounded-lg bg-gray-50 px-3.5 py-2.5 dark:bg-gray-900">
            <dt className="text-gray-500 dark:text-gray-400">Amount</dt>
            <dd className="font-semibold text-indigo-600 dark:text-indigo-400">
              {receipt.amount} {currency}
            </dd>
          </div>

          <div className="rounded-lg border border-gray-100 px-3.5 py-2.5 dark:border-gray-700">
            <dt className="text-xs font-medium uppercase tracking-wide text-gray-500 dark:text-gray-400">
              Resource
            </dt>
            <dd className="mt-1 break-all font-mono text-xs text-gray-900 dark:text-gray-100">
              {receipt.resourceTitle ? `${receipt.resourceTitle} (${receipt.resourceId})` : receipt.resourceId}
            </dd>
          </div>

          <div className="rounded-lg border border-gray-100 px-3.5 py-2.5 dark:border-gray-700">
            <dt className="text-xs font-medium uppercase tracking-wide text-gray-500 dark:text-gray-400">
              Timestamp
            </dt>
            <dd className="mt-1 text-gray-900 dark:text-gray-100">{formattedDate}</dd>
            <dd className="font-mono text-xs text-gray-500 dark:text-gray-400">{receipt.paidAt}</dd>
          </div>

          <div className="rounded-lg border border-gray-100 px-3.5 py-2.5 dark:border-gray-700">
            <div className="flex items-center justify-between">
              <dt className="text-xs font-medium uppercase tracking-wide text-gray-500 dark:text-gray-400">
                Transaction Hash
              </dt>
              {receipt.txHash && (
                <button
                  type="button"
                  onClick={() => void handleCopy("txHash", receipt.txHash!)}
                  className="text-xs text-indigo-600 hover:underline dark:text-indigo-400"
                >
                  {copiedField === "txHash" ? "Copied" : "Copy"}
                </button>
              )}
            </div>
            <dd className="mt-1 break-all font-mono text-xs text-gray-900 dark:text-gray-100">
              {receipt.txHash ? (
                <ExplorerLink type="tx" value={receipt.txHash} className="dark:text-indigo-400">
                  {receipt.txHash} ↗
                </ExplorerLink>
              ) : (
                <span className="font-sans text-gray-500 dark:text-gray-400">
                  Not recorded on this receipt
                </span>
              )}
            </dd>
          </div>

          <div className="rounded-lg border border-gray-100 px-3.5 py-2.5 dark:border-gray-700">
            <div className="flex items-center justify-between">
              <dt className="text-xs font-medium uppercase tracking-wide text-gray-500 dark:text-gray-400">
                Payer
              </dt>
              <button
                type="button"
                onClick={() => void handleCopy("payer", receipt.payerAddress)}
                className="text-xs text-indigo-600 hover:underline dark:text-indigo-400"
              >
                {copiedField === "payer" ? "Copied" : "Copy"}
              </button>
            </div>
            <dd className="mt-1 break-all font-mono text-xs text-gray-900 dark:text-gray-100">
              <ExplorerLink
                type="account"
                value={receipt.payerAddress}
                className="dark:text-indigo-400"
              >
                {receipt.payerAddress} ↗
              </ExplorerLink>
            </dd>
          </div>

          <div className="rounded-lg border border-gray-100 px-3.5 py-2.5 dark:border-gray-700">
            <div className="flex items-center justify-between">
              <dt className="text-xs font-medium uppercase tracking-wide text-gray-500 dark:text-gray-400">
                Recipient
              </dt>
              <button
                type="button"
                onClick={() => void handleCopy("recipient", receipt.recipientAddress)}
                className="text-xs text-indigo-600 hover:underline dark:text-indigo-400"
              >
                {copiedField === "recipient" ? "Copied" : "Copy"}
              </button>
            </div>
            <dd className="mt-1 break-all font-mono text-xs text-gray-900 dark:text-gray-100">
              <ExplorerLink
                type="account"
                value={receipt.recipientAddress}
                className="dark:text-indigo-400"
              >
                {receipt.recipientAddress} ↗
              </ExplorerLink>
            </dd>
          </div>

          {verification && (
            <div className="rounded-lg border border-gray-100 px-3.5 py-2.5 dark:border-gray-700">
              <div className="flex items-center justify-between">
                <dt className="text-xs font-medium uppercase tracking-wide text-gray-500 dark:text-gray-400">
                  Canonical SHA-256 Digest
                </dt>
                <button
                  type="button"
                  onClick={() => void handleCopy("hash", verification.computedHash)}
                  className="text-xs text-indigo-600 hover:underline dark:text-indigo-400"
                >
                  {copiedField === "hash" ? "Copied" : "Copy"}
                </button>
              </div>
              <dd className="mt-1 break-all font-mono text-xs text-gray-700 dark:text-gray-300">
                {verification.computedHash}
              </dd>
            </div>
          )}
        </dl>

        {/* ── Export & Copy Actions ─────────────────────────────────────── */}
        <div className="mt-6 flex flex-wrap gap-2 border-t border-gray-200 pt-4 dark:border-gray-700">
          <button
            type="button"
            onClick={() => void handleCopy("json", JSON.stringify(receipt, null, 2))}
            className="rounded-lg border border-gray-300 px-3 py-2 text-xs font-medium text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-700"
          >
            {copiedField === "json" ? "Copied JSON" : "Copy JSON"}
          </button>
          <button
            type="button"
            onClick={handleDownloadJson}
            className="rounded-lg bg-indigo-600 px-3 py-2 text-xs font-medium text-white hover:bg-indigo-700"
          >
            Download JSON
          </button>
          <button
            type="button"
            onClick={handleDownloadCsv}
            className="rounded-lg border border-indigo-600 px-3 py-2 text-xs font-medium text-indigo-600 hover:bg-indigo-50 dark:border-indigo-400 dark:text-indigo-400 dark:hover:bg-indigo-950/40"
          >
            Download CSV
          </button>
        </div>
      </aside>
    </div>
  );
}
