import React, { useEffect, useState } from "react";
import type { WalletState } from "../hooks/useWalletConnection.js";
import type { WalletId } from "../lib/walletAdapter.js";

interface Props {
  wallet: WalletState;
}

/** Truncates a Stellar address to G…XXXX for display. */
function shortAddress(addr: string): string {
  return `${addr.slice(0, 4)}…${addr.slice(-4)}`;
}

/**
 * Header wallet button + multi-wallet selection modal (#368).
 *
 * - "restoring" → subtle skeleton so the header doesn't jump
 * - "disconnected" / "error" → "Connect wallet" button opening the adapter modal
 * - "connected" → active wallet badge + address chip + switch & disconnect controls
 */
export function WalletButton({ wallet }: Props) {
  const {
    status,
    address,
    adapter,
    adapters,
    lastUsedWalletId,
    error,
    connect,
    switchWallet,
    disconnect,
  } = wallet;

  const [modalOpen, setModalOpen] = useState(false);
  const [connectingId, setConnectingId] = useState<WalletId | null>(null);
  const [availability, setAvailability] = useState<Record<string, boolean>>({});

  // Probe extension availability whenever the selector modal opens.
  useEffect(() => {
    if (!modalOpen) return;
    let cancelled = false;

    async function probeAdapters() {
      const entries = await Promise.all(
        adapters.map(async (item) => {
          try {
            const ok = await item.isAvailable();
            return [item.id, ok] as const;
          } catch {
            return [item.id, false] as const;
          }
        }),
      );
      if (!cancelled) {
        setAvailability(Object.fromEntries(entries));
      }
    }

    void probeAdapters();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !connectingId) {
        setModalOpen(false);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      cancelled = true;
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [modalOpen, adapters, connectingId]);

  async function handleSelectWallet(id: WalletId) {
    setConnectingId(id);
    try {
      if (status === "connected") {
        await switchWallet(id);
      } else {
        await connect(id);
      }
    } finally {
      setConnectingId(null);
    }
  }

  // Close modal automatically once a connection succeeds.
  useEffect(() => {
    if (status === "connected" && address && modalOpen && !connectingId) {
      setModalOpen(false);
    }
  }, [status, address, modalOpen, connectingId]);

  if (status === "restoring") {
    return (
      <div
        aria-label="Restoring wallet connection…"
        className="h-8 w-32 animate-pulse rounded-lg bg-gray-200 dark:bg-gray-700"
      />
    );
  }

  return (
    <>
      {status === "connected" && address ? (
        <div className="flex items-center gap-2">
          {/* Active wallet badge + green dot + address */}
          <span
            title={address}
            className="flex items-center gap-1.5 rounded-lg border border-green-200 bg-green-50 px-3 py-1.5 text-sm font-medium text-green-800 dark:border-green-800 dark:bg-green-950 dark:text-green-300"
          >
            <span
              aria-hidden="true"
              className="inline-block h-2 w-2 rounded-full bg-green-500 dark:bg-green-400"
            />
            {adapter && (
              <span className="text-xs font-semibold opacity-80">{adapter.name}</span>
            )}
            <span>{shortAddress(address)}</span>
          </span>

          {/* Switch wallet */}
          <button
            onClick={() => setModalOpen(true)}
            aria-label="Switch wallet"
            title="Switch wallet"
            className="rounded-lg border border-gray-200 bg-white px-2.5 py-1.5 text-sm font-medium text-gray-600 hover:bg-gray-50 hover:text-gray-900 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700 dark:hover:text-gray-100"
          >
            Switch
          </button>

          {/* Disconnect */}
          <button
            onClick={disconnect}
            aria-label="Disconnect wallet"
            title="Disconnect wallet"
            className="rounded-lg border border-gray-200 bg-white px-3 py-1.5 text-sm font-medium text-gray-600 hover:bg-gray-50 hover:text-gray-900 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-400 dark:hover:bg-gray-700 dark:hover:text-gray-100"
          >
            Disconnect
          </button>
        </div>
      ) : (
        <div className="flex flex-col items-end gap-1">
          <button
            onClick={() => setModalOpen(true)}
            className="rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-700 focus:outline-none focus:ring-2 focus:ring-indigo-400 dark:bg-indigo-500 dark:hover:bg-indigo-600"
          >
            Connect wallet
          </button>
          {error && !modalOpen && (
            <p role="alert" className="max-w-xs text-right text-xs text-red-500 dark:text-red-400">
              {error}
            </p>
          )}
        </div>
      )}

      {/* ── Wallet selection modal ──────────────────────────────────────── */}
      {modalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget && !connectingId) setModalOpen(false);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="wallet-selector-title"
            className="w-full max-w-md rounded-2xl bg-white p-6 shadow-xl dark:bg-gray-800"
          >
            <div className="mb-4 flex items-center justify-between">
              <div>
                <h2
                  id="wallet-selector-title"
                  className="text-lg font-semibold text-gray-900 dark:text-gray-100"
                >
                  {status === "connected" ? "Switch Stellar Wallet" : "Connect a Stellar Wallet"}
                </h2>
                <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
                  Choose any SEP-43 compatible wallet to sign payments and transactions.
                </p>
              </div>
              <button
                onClick={() => setModalOpen(false)}
                disabled={Boolean(connectingId)}
                aria-label="Close wallet selector"
                className="rounded-full p-1.5 text-gray-400 hover:bg-gray-100 hover:text-gray-600 disabled:opacity-50 dark:hover:bg-gray-700"
              >
                ✕
              </button>
            </div>

            {error && (
              <div
                role="alert"
                className="mb-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-800 dark:bg-red-950/60 dark:text-red-300"
              >
                {error}
              </div>
            )}

            <ul className="space-y-2.5">
              {adapters.map((item) => {
                const isDetected = availability[item.id];
                const isCurrent = status === "connected" && adapter?.id === item.id;
                const isLastUsed = lastUsedWalletId === item.id && !isCurrent;
                const isConnecting = connectingId === item.id;

                return (
                  <li
                    key={item.id}
                    className="flex items-center justify-between gap-3 rounded-xl border border-gray-200 p-3 dark:border-gray-700"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-sm font-semibold text-gray-900 dark:text-gray-100">
                          {item.name}
                        </span>
                        {isCurrent && (
                          <span className="rounded-full bg-green-100 px-2 py-0.5 text-[10px] font-medium text-green-700 dark:bg-green-900/50 dark:text-green-300">
                            Connected
                          </span>
                        )}
                        {isLastUsed && (
                          <span className="rounded-full bg-indigo-100 px-2 py-0.5 text-[10px] font-medium text-indigo-700 dark:bg-indigo-900/50 dark:text-indigo-300">
                            Last used
                          </span>
                        )}
                        {isDetected === true && !isCurrent && (
                          <span className="rounded-full bg-gray-100 px-2 py-0.5 text-[10px] font-medium text-gray-600 dark:bg-gray-700 dark:text-gray-300">
                            Detected
                          </span>
                        )}
                      </div>
                      <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
                        {item.description}
                      </p>
                      {isDetected === false && (
                        <a
                          href={item.installUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="mt-1 inline-block text-xs font-medium text-indigo-600 hover:underline dark:text-indigo-400"
                        >
                          Install {item.name} ↗
                        </a>
                      )}
                    </div>

                    <button
                      onClick={() => void handleSelectWallet(item.id)}
                      disabled={Boolean(connectingId) || isCurrent}
                      className="shrink-0 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-indigo-500 dark:hover:bg-indigo-600"
                    >
                      {isConnecting ? "Connecting…" : isCurrent ? "Active" : "Connect"}
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        </div>
      )}
    </>
  );
}
