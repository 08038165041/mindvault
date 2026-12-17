import { useCallback, useEffect, useRef, useState } from "react";
import {
  getWalletAdapter,
  getWalletAdapters,
  setActiveWalletAdapter,
  type WalletAdapter,
  type WalletId,
} from "../lib/walletAdapter.js";

export type WalletStatus = "restoring" | "disconnected" | "connected" | "error";

export interface WalletState {
  status: WalletStatus;
  address: string | null;
  networkPassphrase: string | null;
  walletId: WalletId | null;
  adapter: WalletAdapter | null;
  adapters: readonly WalletAdapter[];
  lastUsedWalletId: WalletId | null;
  error: string | null;
  connect: (walletId?: WalletId) => Promise<void>;
  switchWallet: (walletId: WalletId) => Promise<void>;
  disconnect: () => void;
}

export const WALLET_ADDRESS_STORAGE_KEY = "mindvault-wallet-address";
export const WALLET_ADAPTER_STORAGE_KEY = "mindvault-wallet-adapter";

function readStoredWalletId(): WalletId | null {
  const raw = localStorage.getItem(WALLET_ADAPTER_STORAGE_KEY);
  if (raw === "freighter" || raw === "xbull" || raw === "albedo" || raw === "lobstr") {
    return raw;
  }
  return null;
}

/**
 * Manages multi-wallet Stellar connection with localStorage persistence (#368).
 *
 * - Persists both the connected public key and the last-used wallet adapter ID.
 * - On mount, silently re-validates a previously stored Freighter / extension
 *   session (defaulting legacy sessions without an adapter key to Freighter).
 * - Switching wallets cleanly disconnects the prior adapter and clears address
 *   and network state before connecting the new adapter so no stale state leaks.
 */
export function useWalletConnection(
  customAdapters?: readonly WalletAdapter[],
): WalletState {
  const adapters = customAdapters ?? getWalletAdapters();

  const [status, setStatus] = useState<WalletStatus>("restoring");
  const [address, setAddress] = useState<string | null>(null);
  const [networkPassphrase, setNetworkPassphrase] = useState<string | null>(null);
  const [walletId, setWalletId] = useState<WalletId | null>(null);
  const [adapter, setAdapter] = useState<WalletAdapter | null>(null);
  const [lastUsedWalletId, setLastUsedWalletId] = useState<WalletId | null>(() =>
    readStoredWalletId(),
  );
  const [error, setError] = useState<string | null>(null);

  // Monotonic token to prevent out-of-order async connects/restores from overwriting newer state.
  const epochRef = useRef(0);
  const activeAdapterRef = useRef<WalletAdapter | null>(null);

  const findAdapter = useCallback(
    (id: WalletId): WalletAdapter | undefined => {
      if (customAdapters) return customAdapters.find((a) => a.id === id);
      return getWalletAdapter(id);
    },
    [customAdapters],
  );

  // ── Restore on mount ──────────────────────────────────────────────────────
  useEffect(() => {
    const myEpoch = ++epochRef.current;
    const storedAddress = localStorage.getItem(WALLET_ADDRESS_STORAGE_KEY);
    const storedWalletId = readStoredWalletId();

    if (!storedAddress) {
      setStatus("disconnected");
      return;
    }

    // Legacy sessions only persisted mindvault-wallet-address; default to Freighter.
    const targetId: WalletId = storedWalletId ?? "freighter";
    const targetAdapter = findAdapter(targetId);

    if (!targetAdapter) {
      localStorage.removeItem(WALLET_ADDRESS_STORAGE_KEY);
      setStatus("disconnected");
      return;
    }

    async function restore() {
      try {
        const available = await targetAdapter!.isAvailable();
        if (epochRef.current !== myEpoch) return;
        if (!available) {
          localStorage.removeItem(WALLET_ADDRESS_STORAGE_KEY);
          setStatus("disconnected");
          return;
        }

        const liveAddress = await targetAdapter!.getPublicKey();
        if (epochRef.current !== myEpoch) return;

        if (liveAddress && liveAddress === storedAddress) {
          const net = targetAdapter!.getNetworkDetails
            ? await targetAdapter!.getNetworkDetails().catch(() => null)
            : null;
          if (epochRef.current !== myEpoch) return;

          activeAdapterRef.current = targetAdapter!;
          setActiveWalletAdapter(targetAdapter!);
          setAdapter(targetAdapter!);
          setWalletId(targetAdapter!.id);
          setLastUsedWalletId(targetAdapter!.id);
          setAddress(liveAddress);
          setNetworkPassphrase(net?.networkPassphrase ?? null);
          setStatus("connected");
        } else {
          localStorage.removeItem(WALLET_ADDRESS_STORAGE_KEY);
          setStatus("disconnected");
        }
      } catch {
        if (epochRef.current !== myEpoch) return;
        localStorage.removeItem(WALLET_ADDRESS_STORAGE_KEY);
        setStatus("disconnected");
      }
    }

    void restore();
  }, [findAdapter]);

  // ── Connect ───────────────────────────────────────────────────────────────
  const connect = useCallback(
    async (requestedWalletId?: WalletId) => {
      const myEpoch = ++epochRef.current;
      const targetId: WalletId = requestedWalletId ?? readStoredWalletId() ?? "freighter";
      const targetAdapter = findAdapter(targetId);

      // Clear any previous wallet state before attempting a new connection.
      const prevAdapter = activeAdapterRef.current;
      if (prevAdapter && prevAdapter.id !== targetId) {
        try {
          await prevAdapter.disconnect?.();
        } catch {
          // Best-effort disconnect when switching adapters.
        }
      }

      activeAdapterRef.current = null;
      setActiveWalletAdapter(null);
      setAdapter(null);
      setWalletId(null);
      setAddress(null);
      setNetworkPassphrase(null);
      setError(null);
      localStorage.removeItem(WALLET_ADDRESS_STORAGE_KEY);

      if (!targetAdapter) {
        setError(`Unsupported wallet adapter: ${targetId}`);
        setStatus("error");
        return;
      }

      try {
        const result = await targetAdapter.connect();
        if (epochRef.current !== myEpoch) return;

        let resolvedNetwork = result.networkPassphrase ?? null;
        if (!resolvedNetwork && targetAdapter.getNetworkDetails) {
          const details = await targetAdapter.getNetworkDetails().catch(() => null);
          if (epochRef.current !== myEpoch) return;
          resolvedNetwork = details?.networkPassphrase ?? null;
        }

        localStorage.setItem(WALLET_ADDRESS_STORAGE_KEY, result.address);
        localStorage.setItem(WALLET_ADAPTER_STORAGE_KEY, targetAdapter.id);

        activeAdapterRef.current = targetAdapter;
        setActiveWalletAdapter(targetAdapter);
        setAdapter(targetAdapter);
        setWalletId(targetAdapter.id);
        setLastUsedWalletId(targetAdapter.id);
        setAddress(result.address);
        setNetworkPassphrase(resolvedNetwork);
        setStatus("connected");
      } catch (err) {
        if (epochRef.current !== myEpoch) return;
        const message = err instanceof Error ? err.message : "Failed to connect wallet.";
        setError(message);
        setStatus("error");
      }
    },
    [findAdapter],
  );

  // ── Switch Wallet ─────────────────────────────────────────────────────────
  const switchWallet = useCallback(
    async (nextWalletId: WalletId) => {
      await connect(nextWalletId);
    },
    [connect],
  );

  // ── Disconnect ────────────────────────────────────────────────────────────
  const disconnect = useCallback(() => {
    epochRef.current++;
    const prevAdapter = activeAdapterRef.current;
    activeAdapterRef.current = null;
    setActiveWalletAdapter(null);

    if (prevAdapter?.disconnect) {
      Promise.resolve(prevAdapter.disconnect()).catch(() => {});
    }

    localStorage.removeItem(WALLET_ADDRESS_STORAGE_KEY);
    setAdapter(null);
    setWalletId(null);
    setAddress(null);
    setNetworkPassphrase(null);
    setStatus("disconnected");
    setError(null);
  }, []);

  return {
    status,
    address,
    networkPassphrase,
    walletId,
    adapter,
    adapters,
    lastUsedWalletId,
    error,
    connect,
    switchWallet,
    disconnect,
  };
}
