import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fetchBuyerPayments, type PaymentReceipt } from "../api/payments.js";
import { ReceiptDetailDrawer } from "./ReceiptDetailDrawer.js";
import { buildCsv, downloadTextFile } from "../lib/csvExport.js";

interface Props {
  initialWallet?: string;
  /** Number of rows per page (defaults to 10). */
  pageSize?: number;
}

const DEFAULT_PAGE_SIZE = 10;

export function buildPurchasesCsv(rows: readonly PaymentReceipt[]): string {
  return buildCsv(
    [
      "Receipt ID",
      "Resource ID",
      "Amount (USDC)",
      "Payer Address",
      "Recipient Address",
      "Paid At",
      "Transaction Hash",
    ],
    rows.map((p) => [
      p.id,
      p.resourceId,
      p.amount,
      p.payerAddress,
      p.recipientAddress,
      p.paidAt,
      p.txHash ?? "",
    ]),
  );
}

export function PurchasesDashboard({
  initialWallet = "",
  pageSize = DEFAULT_PAGE_SIZE,
}: Props) {
  const [address, setAddress] = useState(initialWallet);
  const [lastSearchedAddress, setLastSearchedAddress] = useState(initialWallet);
  const [payments, setPayments] = useState<PaymentReceipt[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hasSearched, setHasSearched] = useState(false);

  const [filterQuery, setFilterQuery] = useState("");
  const [page, setPage] = useState(1);
  const [selectedReceipt, setSelectedReceipt] = useState<PaymentReceipt | null>(null);

  const abortRef = useRef<AbortController | null>(null);

  const handleSearch = useCallback(async (searchAddress: string) => {
    const trimmed = searchAddress.trim();
    if (!trimmed) return;

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setLoading(true);
    setError(null);
    setLastSearchedAddress(trimmed);
    setPage(1);

    try {
      const data = await fetchBuyerPayments(trimmed, controller.signal);
      if (controller.signal.aborted) return;
      setPayments(data);
      setHasSearched(true);
    } catch (err: unknown) {
      if (controller.signal.aborted) return;
      setError(err instanceof Error ? err.message : "Failed to load purchases");
    } finally {
      if (!controller.signal.aborted) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (initialWallet) {
      setAddress(initialWallet);
      void handleSearch(initialWallet);
    }
    return () => {
      abortRef.current?.abort();
    };
  }, [initialWallet, handleSearch]);

  const onSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void handleSearch(address);
  };

  const filteredPayments = useMemo(() => {
    const q = filterQuery.trim().toLowerCase();
    if (!q) return payments;
    return payments.filter(
      (p) =>
        p.id.toLowerCase().includes(q) ||
        p.resourceId.toLowerCase().includes(q) ||
        (p.resourceTitle?.toLowerCase().includes(q) ?? false) ||
        p.recipientAddress.toLowerCase().includes(q) ||
        (p.txHash?.toLowerCase().includes(q) ?? false),
    );
  }, [payments, filterQuery]);

  const totalPages = Math.max(1, Math.ceil(filteredPayments.length / pageSize));
  const safePage = Math.min(page, totalPages);

  const paginatedPayments = useMemo(() => {
    const start = (safePage - 1) * pageSize;
    return filteredPayments.slice(start, start + pageSize);
  }, [filteredPayments, safePage, pageSize]);

  const handleExportCsv = () => {
    const csv = buildPurchasesCsv(filteredPayments);
    downloadTextFile(csv, "mindvault-purchases.csv", "text/csv;charset=utf-8");
  };

  const handleExportJson = () => {
    downloadTextFile(
      JSON.stringify(filteredPayments, null, 2),
      "mindvault-purchases.json",
      "application/json;charset=utf-8",
    );
  };

  return (
    <div className="rounded-xl border border-gray-200 bg-white p-6 shadow-sm dark:border-gray-700 dark:bg-gray-800">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-xl font-bold text-gray-900 dark:text-gray-100">My Purchases</h2>
          <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
            Enter your wallet address to inspect, export, and cryptographically verify purchase
            receipts.
          </p>
        </div>

        {payments.length > 0 && !loading && (
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={handleExportCsv}
              disabled={filteredPayments.length === 0}
              className="rounded-lg border border-gray-300 px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-700"
            >
              Export CSV
            </button>
            <button
              type="button"
              onClick={handleExportJson}
              disabled={filteredPayments.length === 0}
              className="rounded-lg border border-gray-300 px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-700"
            >
              Export JSON
            </button>
          </div>
        )}
      </div>

      <form onSubmit={onSubmit} className="mt-6 flex max-w-md gap-3">
        <input
          type="text"
          aria-label="Wallet address"
          value={address}
          onChange={(e) => setAddress(e.target.value)}
          placeholder="G..."
          className="block w-full rounded-lg border-gray-300 shadow-sm focus:border-indigo-500 focus:ring-indigo-500 sm:text-sm dark:border-gray-600 dark:bg-gray-700 dark:text-gray-100 dark:placeholder-gray-400"
          required
        />
        <button
          type="submit"
          disabled={loading}
          className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
        >
          {loading ? "Searching..." : "Search"}
        </button>
      </form>

      {/* ── Error State with Retry ──────────────────────────────────────── */}
      {error && !loading && (
        <div
          role="alert"
          className="mt-6 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700 dark:border-red-800 dark:bg-red-950/50 dark:text-red-300"
        >
          <span>{error}</span>
          <button
            type="button"
            onClick={() => void handleSearch(lastSearchedAddress || address)}
            className="rounded-md bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-700"
          >
            Retry
          </button>
        </div>
      )}

      {/* ── Loading Skeleton ────────────────────────────────────────────── */}
      {loading && (
        <div
          data-testid="purchases-loading-skeleton"
          role="status"
          aria-busy="true"
          aria-label="Loading purchases"
          className="mt-8 space-y-3"
        >
          {[0, 1, 2].map((idx) => (
            <div
              key={idx}
              className="h-12 w-full animate-pulse rounded-lg bg-gray-100 dark:bg-gray-700/60"
            />
          ))}
        </div>
      )}

      {/* ── Empty State (No Purchases) ──────────────────────────────────── */}
      {hasSearched && !loading && !error && payments.length === 0 && (
        <div className="mt-8 rounded-lg border border-dashed border-gray-300 p-8 text-center dark:border-gray-700">
          <p className="text-sm font-medium text-gray-700 dark:text-gray-300">
            No purchases found for this address.
          </p>
          <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
            Completed x402 resource purchases paid from this Stellar wallet will appear here.
          </p>
        </div>
      )}

      {/* ── Purchases Table + Filtering + Pagination ────────────────────── */}
      {!loading && payments.length > 0 && (
        <div className="mt-6 space-y-4">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <input
              type="search"
              aria-label="Filter purchases"
              value={filterQuery}
              onChange={(e) => {
                setFilterQuery(e.target.value);
                setPage(1);
              }}
              placeholder="Filter by resource, receipt ID, recipient, or tx hash..."
              className="block w-full max-w-sm rounded-lg border-gray-300 text-sm shadow-sm focus:border-indigo-500 focus:ring-indigo-500 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-100 dark:placeholder-gray-400"
            />
            <p className="text-xs text-gray-500 dark:text-gray-400">
              Showing {filteredPayments.length === 0 ? 0 : (safePage - 1) * pageSize + 1}–
              {Math.min(safePage * pageSize, filteredPayments.length)} of {filteredPayments.length}{" "}
              {filteredPayments.length === 1 ? "purchase" : "purchases"}
            </p>
          </div>

          {filteredPayments.length === 0 ? (
            <div className="rounded-lg border border-dashed border-gray-300 p-6 text-center dark:border-gray-700">
              <p className="text-sm text-gray-600 dark:text-gray-300">
                No purchases match &ldquo;{filterQuery}&rdquo;.
              </p>
              <button
                type="button"
                onClick={() => {
                  setFilterQuery("");
                  setPage(1);
                }}
                className="mt-2 text-xs font-medium text-indigo-600 hover:underline dark:text-indigo-400"
              >
                Clear filter
              </button>
            </div>
          ) : (
            <>
              <div className="overflow-x-auto rounded-lg border border-gray-200 dark:border-gray-700">
                <table className="min-w-full divide-y divide-gray-200 dark:divide-gray-700">
                  <thead className="bg-gray-50 dark:bg-gray-900/50">
                    <tr>
                      <th
                        scope="col"
                        className="px-6 py-3 text-left text-xs font-medium uppercase tracking-wider text-gray-500 dark:text-gray-400"
                      >
                        Resource
                      </th>
                      <th
                        scope="col"
                        className="px-6 py-3 text-left text-xs font-medium uppercase tracking-wider text-gray-500 dark:text-gray-400"
                      >
                        Date
                      </th>
                      <th
                        scope="col"
                        className="px-6 py-3 text-left text-xs font-medium uppercase tracking-wider text-gray-500 dark:text-gray-400"
                      >
                        Amount
                      </th>
                      <th
                        scope="col"
                        className="px-6 py-3 text-left text-xs font-medium uppercase tracking-wider text-gray-500 dark:text-gray-400"
                      >
                        Authenticity
                      </th>
                      <th
                        scope="col"
                        className="px-6 py-3 text-right text-xs font-medium uppercase tracking-wider text-gray-500 dark:text-gray-400"
                      >
                        Receipt
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-200 bg-white dark:divide-gray-700 dark:bg-gray-800">
                    {paginatedPayments.map((p) => (
                      <tr key={p.id}>
                        <td className="whitespace-nowrap px-6 py-4 text-sm font-medium text-gray-900 dark:text-gray-100">
                          {p.resourceTitle ?? `${p.resourceId.slice(0, 8)}...`}
                        </td>
                        <td className="whitespace-nowrap px-6 py-4 text-sm text-gray-500 dark:text-gray-400">
                          {new Date(p.paidAt).toLocaleDateString()}
                        </td>
                        <td className="whitespace-nowrap px-6 py-4 text-sm text-gray-500 dark:text-gray-400">
                          {p.amount} {p.currency ?? "USDC"}
                        </td>
                        <td className="whitespace-nowrap px-6 py-4 text-xs">
                          {p.signature ? (
                            <span className="inline-flex items-center rounded-full bg-emerald-100 px-2 py-0.5 font-medium text-emerald-800 dark:bg-emerald-900/50 dark:text-emerald-300">
                              Signed
                            </span>
                          ) : (
                            <span className="inline-flex items-center rounded-full bg-gray-100 px-2 py-0.5 font-medium text-gray-600 dark:bg-gray-700 dark:text-gray-300">
                              Standard
                            </span>
                          )}
                        </td>
                        <td className="whitespace-nowrap px-6 py-4 text-right text-sm font-medium">
                          <button
                            type="button"
                            onClick={() => setSelectedReceipt(p)}
                            className="text-indigo-600 hover:text-indigo-900 dark:text-indigo-400 dark:hover:text-indigo-300"
                          >
                            Inspect receipt
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {totalPages > 1 && (
                <nav
                  aria-label="Purchases pagination"
                  className="flex items-center justify-between pt-2 text-sm"
                >
                  <button
                    type="button"
                    onClick={() => setPage((prev) => Math.max(1, prev - 1))}
                    disabled={safePage <= 1}
                    className="rounded-lg border border-gray-300 px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-700"
                  >
                    Previous
                  </button>
                  <span className="text-xs text-gray-600 dark:text-gray-400">
                    Page {safePage} of {totalPages}
                  </span>
                  <button
                    type="button"
                    onClick={() => setPage((prev) => Math.min(totalPages, prev + 1))}
                    disabled={safePage >= totalPages}
                    className="rounded-lg border border-gray-300 px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-700"
                  >
                    Next
                  </button>
                </nav>
              )}
            </>
          )}
        </div>
      )}

      <ReceiptDetailDrawer receipt={selectedReceipt} onClose={() => setSelectedReceipt(null)} />
    </div>
  );
}
