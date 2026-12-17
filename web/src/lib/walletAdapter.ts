/// <reference path="../types/freighter.d.ts" />
/**
 * Multi-wallet SEP-43 adapter abstraction (#368).
 *
 * Removes hard lock-in to `window.freighterApi` by providing a uniform
 * `WalletAdapter` interface compatible with Stellar Wallets Kit (SEP-43)
 * across Freighter, xBull, Albedo, and LOBSTR.
 */

export type WalletId = "freighter" | "xbull" | "albedo" | "lobstr";

export interface SignTransactionOptions {
  networkPassphrase?: string;
  address?: string;
}

export interface SignTransactionResult {
  signedTxXdr: string;
  signerAddress?: string;
}

export interface SignAuthEntryOptions {
  networkPassphrase?: string;
  address?: string;
}

export interface SignAuthEntryResult {
  signedAuthEntry: string;
  signerAddress?: string;
}

export interface WalletNetworkDetails {
  network?: string;
  networkPassphrase?: string;
}

export interface WalletConnectionResult {
  address: string;
  networkPassphrase?: string;
}

export interface WalletAdapter {
  readonly id: WalletId;
  readonly name: string;
  readonly description: string;
  readonly installUrl: string;
  /** Whether the wallet natively supports Soroban SEP-43 auth-entry signing. */
  readonly supportsAuthEntry: boolean;
  isAvailable: () => Promise<boolean>;
  connect: () => Promise<WalletConnectionResult>;
  disconnect?: () => Promise<void> | void;
  getPublicKey: () => Promise<string | null>;
  getNetworkDetails?: () => Promise<WalletNetworkDetails | null>;
  signTransaction: (xdr: string, opts?: SignTransactionOptions) => Promise<SignTransactionResult>;
  signAuthEntry: (authEntry: string, opts?: SignAuthEntryOptions) => Promise<SignAuthEntryResult>;
}

/**
 * Minimal structural type matching `@creit.tech/stellar-wallets-kit`'s
 * `StellarWalletsKit` instance so external kit instances can plug directly
 * into MindVault's adapter registry without coupling to a single bundle.
 */
export interface StellarWalletsKitLike {
  setWallet?: (walletId: string) => void;
  getAddress: () => Promise<{ address: string }>;
  getNetwork?: () => Promise<{ network?: string; networkPassphrase?: string }>;
  signTransaction: (
    xdr: string,
    opts?: { networkPassphrase?: string; address?: string },
  ) => Promise<{ signedTxXdr: string; signerAddress?: string }>;
  signAuthEntry?: (
    authEntry: string,
    opts?: { networkPassphrase?: string; address?: string },
  ) => Promise<{ signedAuthEntry: string; signerAddress?: string }>;
}

export class WalletUnavailableError extends Error {
  readonly walletId: WalletId;
  readonly installUrl: string;

  constructor(walletId: WalletId, walletName: string, installUrl: string, detail?: string) {
    super(
      detail ??
        `${walletName} wallet not found. Install ${walletName} (${installUrl}) and try again.`,
    );
    this.name = "WalletUnavailableError";
    this.walletId = walletId;
    this.installUrl = installUrl;
  }
}

export class WalletRejectedError extends Error {
  readonly walletId: WalletId;

  constructor(walletId: WalletId, message = "User rejected the wallet request.") {
    super(message);
    this.name = "WalletRejectedError";
    this.walletId = walletId;
  }
}

const REJECTION_PATTERNS = [
  /user\s+(declined|rejected|denied|canceled|cancelled)/i,
  /rejected\s+by\s+user/i,
  /action\s+was\s+canceled/i,
  /cancelled\s+by\s+user/i,
  /user\s+closed/i,
  /popup\s+closed/i,
];

function extractErrorMessage(error: unknown, fallback: string): string {
  if (typeof error === "string" && error.trim()) return error.trim();
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  if (error && typeof error === "object" && "message" in error) {
    const msg = String((error as { message: unknown }).message ?? "").trim();
    if (msg) return msg;
  }
  return fallback;
}

export function normalizeWalletError(
  error: unknown,
  walletId: WalletId,
  fallback: string,
): Error {
  if (error instanceof WalletUnavailableError || error instanceof WalletRejectedError) {
    return error;
  }
  const message = extractErrorMessage(error, fallback);
  if (REJECTION_PATTERNS.some((re) => re.test(message))) {
    return new WalletRejectedError(walletId, message);
  }
  return new Error(message);
}

function networkNameFromPassphrase(passphrase?: string): "testnet" | "public" {
  if (passphrase && passphrase.includes("Public")) return "public";
  return "testnet";
}

// ── Freighter Adapter ────────────────────────────────────────────────────────

export function createFreighterAdapter(): WalletAdapter {
  const id: WalletId = "freighter";
  const name = "Freighter";
  const installUrl = "https://www.freighter.app/";

  return {
    id,
    name,
    description: "Official Stellar browser extension with full SEP-43 Soroban support.",
    installUrl,
    supportsAuthEntry: true,

    async isAvailable(): Promise<boolean> {
      if (typeof window !== "undefined" && window.freighterApi) return true;
      try {
        const mod = await import("@stellar/freighter-api");
        const res = await mod.isConnected();
        return typeof res === "boolean" ? res : Boolean(res?.isConnected);
      } catch {
        return false;
      }
    },

    async connect(): Promise<WalletConnectionResult> {
      const winApi = typeof window !== "undefined" ? window.freighterApi : undefined;

      if (winApi) {
        try {
          const rawConn = await winApi.isConnected();
          const connected = typeof rawConn === "boolean" ? rawConn : Boolean(rawConn?.isConnected);
          if (!connected) {
            throw new Error(
              "Freighter is not connected. Open the extension and unlock your wallet.",
            );
          }
          const address = await winApi.getPublicKey();
          if (!address) {
            throw new Error("Could not retrieve public key from Freighter.");
          }
          let networkPassphrase: string | undefined;
          if (winApi.getNetworkDetails) {
            try {
              const details = await winApi.getNetworkDetails();
              networkPassphrase = details?.networkPassphrase;
            } catch {
              // Non-fatal; network check runs again before signing.
            }
          }
          return { address, networkPassphrase };
        } catch (err) {
          throw normalizeWalletError(err, id, "Failed to connect Freighter wallet.");
        }
      }

      try {
        const mod = await import("@stellar/freighter-api");
        const connRes = await mod.isConnected();
        const connected = typeof connRes === "boolean" ? connRes : Boolean(connRes?.isConnected);
        if (!connected) {
          throw new WalletUnavailableError(
            id,
            name,
            installUrl,
            "Freighter wallet not found. Please install or unlock the Freighter browser extension.",
          );
        }
        const addrRes = await mod.requestAccess();
        if (addrRes && typeof addrRes === "object" && "error" in addrRes && addrRes.error) {
          throw normalizeWalletError(addrRes.error, id, "Failed to connect Freighter wallet.");
        }
        const address =
          typeof addrRes === "string"
            ? addrRes
            : (addrRes as { address?: string })?.address ?? "";
        if (!address) {
          throw new Error("Could not retrieve public key from Freighter.");
        }
        const netDetails = await mod.getNetworkDetails().catch(() => null);
        const networkPassphrase =
          netDetails && !("error" in netDetails && netDetails.error)
            ? ((netDetails as { networkPassphrase?: string }).networkPassphrase ?? undefined)
            : undefined;
        return { address, networkPassphrase };
      } catch (err) {
        throw normalizeWalletError(err, id, "Failed to connect Freighter wallet.");
      }
    },

    async getPublicKey(): Promise<string | null> {
      const winApi = typeof window !== "undefined" ? window.freighterApi : undefined;
      if (winApi) {
        const rawConn = await winApi.isConnected();
        const connected = typeof rawConn === "boolean" ? rawConn : Boolean(rawConn?.isConnected);
        if (!connected) return null;
        const key = await winApi.getPublicKey();
        return key || null;
      }

      try {
        const mod = await import("@stellar/freighter-api");
        const connRes = await mod.isConnected();
        const connected = typeof connRes === "boolean" ? connRes : Boolean(connRes?.isConnected);
        if (!connected) return null;
        const res = await mod.getAddress();
        if (res && typeof res === "object" && "error" in res && res.error) return null;
        const addr = typeof res === "string" ? res : (res as { address?: string })?.address;
        return addr || null;
      } catch {
        return null;
      }
    },

    async getNetworkDetails(): Promise<WalletNetworkDetails | null> {
      const winApi = typeof window !== "undefined" ? window.freighterApi : undefined;
      if (winApi?.getNetworkDetails) {
        try {
          const res = await winApi.getNetworkDetails();
          if (res && !res.error) {
            return { network: res.network, networkPassphrase: res.networkPassphrase };
          }
        } catch {
          return null;
        }
      }

      try {
        const mod = await import("@stellar/freighter-api");
        const res = await mod.getNetworkDetails();
        if (res && typeof res === "object" && "error" in res && res.error) return null;
        const networkPassphrase =
          (res as { networkPassphrase?: string; result?: { networkPassphrase?: string } })
            .networkPassphrase ??
          (res as { result?: { networkPassphrase?: string } }).result?.networkPassphrase;
        const network = (res as { network?: string }).network;
        return { network, networkPassphrase };
      } catch {
        return null;
      }
    },

    async signTransaction(
      xdr: string,
      opts?: SignTransactionOptions,
    ): Promise<SignTransactionResult> {
      const winApi = typeof window !== "undefined" ? window.freighterApi : undefined;
      if (winApi) {
        try {
          const res = await winApi.signTransaction(xdr, {
            networkPassphrase: opts?.networkPassphrase ?? "",
            address: opts?.address,
          });
          if (typeof res === "string") {
            return { signedTxXdr: res, signerAddress: opts?.address };
          }
          if (res.error) {
            throw normalizeWalletError(res.error, id, "Failed to sign transaction.");
          }
          if (!res.signedTxXdr) {
            throw new Error("Freighter returned no signed transaction.");
          }
          return {
            signedTxXdr: res.signedTxXdr,
            signerAddress: res.signerAddress ?? opts?.address,
          };
        } catch (err) {
          throw normalizeWalletError(err, id, "Failed to sign transaction.");
        }
      }

      try {
        const mod = await import("@stellar/freighter-api");
        const res = await mod.signTransaction(xdr, {
          networkPassphrase: opts?.networkPassphrase,
          address: opts?.address,
        });
        if (res.error) {
          throw normalizeWalletError(res.error, id, "Failed to sign transaction.");
        }
        return {
          signedTxXdr: res.signedTxXdr,
          signerAddress: res.signerAddress ?? opts?.address,
        };
      } catch (err) {
        throw normalizeWalletError(err, id, "Failed to sign transaction.");
      }
    },

    async signAuthEntry(
      authEntry: string,
      opts?: SignAuthEntryOptions,
    ): Promise<SignAuthEntryResult> {
      const winApi = typeof window !== "undefined" ? window.freighterApi : undefined;
      if (winApi?.signAuthEntry) {
        try {
          const res = await winApi.signAuthEntry(authEntry, opts);
          if (typeof res === "string") {
            return { signedAuthEntry: res, signerAddress: opts?.address };
          }
          if (res.error) {
            throw normalizeWalletError(res.error, id, "Failed to sign payment.");
          }
          if (!res.signedAuthEntry) {
            throw new Error("Freighter returned no signed authorization entry.");
          }
          return {
            signedAuthEntry: res.signedAuthEntry,
            signerAddress: res.signerAddress ?? opts?.address,
          };
        } catch (err) {
          throw normalizeWalletError(err, id, "Failed to sign payment.");
        }
      }

      try {
        const mod = await import("@stellar/freighter-api");
        const res = await mod.signAuthEntry(authEntry, {
          networkPassphrase: opts?.networkPassphrase,
          address: opts?.address,
        });
        if (res.error) {
          throw normalizeWalletError(res.error, id, "Failed to sign payment.");
        }
        if (res.signedAuthEntry == null) {
          throw new Error("Freighter returned no signed authorization entry.");
        }
        return {
          signedAuthEntry: res.signedAuthEntry,
          signerAddress: res.signerAddress ?? opts?.address,
        };
      } catch (err) {
        throw normalizeWalletError(err, id, "Failed to sign payment.");
      }
    },
  };
}

// ── xBull Adapter ────────────────────────────────────────────────────────────

export function createXBullAdapter(): WalletAdapter {
  const id: WalletId = "xbull";
  const name = "xBull";
  const installUrl = "https://xbull.app/";

  function requireSdk() {
    const sdk = typeof window !== "undefined" ? window.xBullSDK : undefined;
    if (!sdk) {
      throw new WalletUnavailableError(id, name, installUrl);
    }
    return sdk;
  }

  return {
    id,
    name,
    description: "Desktop & mobile Stellar wallet supporting Soroban transactions.",
    installUrl,
    supportsAuthEntry: true,

    async isAvailable(): Promise<boolean> {
      return typeof window !== "undefined" && Boolean(window.xBullSDK);
    },

    async connect(): Promise<WalletConnectionResult> {
      const sdk = requireSdk();
      try {
        await sdk.connect({ canRequestPublicKey: true, canRequestSign: true });
        const address = await sdk.getPublicKey();
        if (!address) throw new Error("Could not retrieve public key from xBull.");
        return { address };
      } catch (err) {
        throw normalizeWalletError(err, id, "Failed to connect xBull wallet.");
      }
    },

    async disconnect(): Promise<void> {
      if (typeof window !== "undefined" && window.xBullSDK?.closeConnections) {
        await window.xBullSDK.closeConnections();
      }
    },

    async getPublicKey(): Promise<string | null> {
      const sdk = typeof window !== "undefined" ? window.xBullSDK : undefined;
      if (!sdk) return null;
      try {
        const key = await sdk.getPublicKey();
        return key || null;
      } catch {
        return null;
      }
    },

    async signTransaction(
      xdr: string,
      opts?: SignTransactionOptions,
    ): Promise<SignTransactionResult> {
      const sdk = requireSdk();
      try {
        const signedTxXdr = await sdk.sign({
          xdr,
          network: opts?.networkPassphrase,
          publicKey: opts?.address,
        });
        if (!signedTxXdr) throw new Error("xBull returned no signed transaction.");
        return { signedTxXdr, signerAddress: opts?.address };
      } catch (err) {
        throw normalizeWalletError(err, id, "xBull failed to sign transaction.");
      }
    },

    async signAuthEntry(
      authEntry: string,
      opts?: SignAuthEntryOptions,
    ): Promise<SignAuthEntryResult> {
      const sdk = requireSdk();
      if (!sdk.signAuthEntry) {
        throw new Error("This xBull version does not support SEP-43 auth-entry signing.");
      }
      try {
        const res = await sdk.signAuthEntry({
          authEntry,
          networkPassphrase: opts?.networkPassphrase,
          publicKey: opts?.address,
        });
        if (typeof res === "string") {
          return { signedAuthEntry: res, signerAddress: opts?.address };
        }
        return {
          signedAuthEntry: res.signedAuthEntry,
          signerAddress: res.signerAddress ?? opts?.address,
        };
      } catch (err) {
        throw normalizeWalletError(err, id, "xBull failed to sign authorization entry.");
      }
    },
  };
}

// ── Albedo Adapter ───────────────────────────────────────────────────────────

export function createAlbedoAdapter(): WalletAdapter {
  const id: WalletId = "albedo";
  const name = "Albedo";
  const installUrl = "https://albedo.link/";

  function requireAlbedo() {
    const api = typeof window !== "undefined" ? window.albedo : undefined;
    if (!api) {
      throw new WalletUnavailableError(id, name, installUrl);
    }
    return api;
  }

  return {
    id,
    name,
    description: "Web-based Stellar signer — works on desktop and mobile browsers.",
    installUrl,
    supportsAuthEntry: true,

    async isAvailable(): Promise<boolean> {
      return typeof window !== "undefined" && Boolean(window.albedo);
    },

    async connect(): Promise<WalletConnectionResult> {
      const api = requireAlbedo();
      try {
        const res = await api.publicKey({});
        if (!res?.pubkey) throw new Error("Could not retrieve public key from Albedo.");
        return { address: res.pubkey };
      } catch (err) {
        throw normalizeWalletError(err, id, "Failed to connect Albedo wallet.");
      }
    },

    async getPublicKey(): Promise<string | null> {
      // Albedo is popup-based; avoid opening a popup silently during restore.
      return null;
    },

    async signTransaction(
      xdr: string,
      opts?: SignTransactionOptions,
    ): Promise<SignTransactionResult> {
      const api = requireAlbedo();
      try {
        const res = await api.tx({
          xdr,
          network: networkNameFromPassphrase(opts?.networkPassphrase),
          pubkey: opts?.address,
          submit: false,
        });
        if (!res?.signed_envelope_xdr) {
          throw new Error("Albedo returned no signed transaction.");
        }
        return {
          signedTxXdr: res.signed_envelope_xdr,
          signerAddress: res.pubkey ?? opts?.address,
        };
      } catch (err) {
        throw normalizeWalletError(err, id, "Albedo failed to sign transaction.");
      }
    },

    async signAuthEntry(
      authEntry: string,
      opts?: SignAuthEntryOptions,
    ): Promise<SignAuthEntryResult> {
      const api = requireAlbedo();
      if (!api.signAuthEntry) {
        throw new Error("Albedo does not support SEP-43 auth-entry signing in this environment.");
      }
      try {
        const res = await api.signAuthEntry({
          authEntry,
          network: networkNameFromPassphrase(opts?.networkPassphrase),
          pubkey: opts?.address,
        });
        return {
          signedAuthEntry: res.signedAuthEntry,
          signerAddress: res.signerAddress ?? opts?.address,
        };
      } catch (err) {
        throw normalizeWalletError(err, id, "Albedo failed to sign authorization entry.");
      }
    },
  };
}

// ── LOBSTR Adapter ───────────────────────────────────────────────────────────

export function createLobstrAdapter(): WalletAdapter {
  const id: WalletId = "lobstr";
  const name = "LOBSTR";
  const installUrl = "https://lobstr.co/";

  function requireLobstr() {
    const ext = typeof window !== "undefined" ? window.lobstrSignerExtension : undefined;
    if (!ext) {
      throw new WalletUnavailableError(id, name, installUrl);
    }
    return ext;
  }

  return {
    id,
    name,
    description: "LOBSTR Signer Extension & mobile wallet for Stellar.",
    installUrl,
    supportsAuthEntry: true,

    async isAvailable(): Promise<boolean> {
      if (typeof window === "undefined" || !window.lobstrSignerExtension) return false;
      try {
        return await window.lobstrSignerExtension.isConnected();
      } catch {
        return false;
      }
    },

    async connect(): Promise<WalletConnectionResult> {
      const ext = requireLobstr();
      try {
        const connected = await ext.isConnected();
        if (!connected) {
          throw new WalletUnavailableError(
            id,
            name,
            installUrl,
            "LOBSTR Signer Extension is not connected. Open LOBSTR and try again.",
          );
        }
        const address = await ext.getPublicKey();
        if (!address) throw new Error("Could not retrieve public key from LOBSTR.");
        return { address };
      } catch (err) {
        throw normalizeWalletError(err, id, "Failed to connect LOBSTR wallet.");
      }
    },

    async getPublicKey(): Promise<string | null> {
      const ext = typeof window !== "undefined" ? window.lobstrSignerExtension : undefined;
      if (!ext) return null;
      try {
        if (!(await ext.isConnected())) return null;
        const key = await ext.getPublicKey();
        return key || null;
      } catch {
        return null;
      }
    },

    async signTransaction(
      xdr: string,
      opts?: SignTransactionOptions,
    ): Promise<SignTransactionResult> {
      const ext = requireLobstr();
      try {
        const signedTxXdr = await ext.signTransaction(xdr);
        if (!signedTxXdr) throw new Error("LOBSTR returned no signed transaction.");
        return { signedTxXdr, signerAddress: opts?.address };
      } catch (err) {
        throw normalizeWalletError(err, id, "LOBSTR failed to sign transaction.");
      }
    },

    async signAuthEntry(
      authEntry: string,
      opts?: SignAuthEntryOptions,
    ): Promise<SignAuthEntryResult> {
      const ext = requireLobstr();
      if (!ext.signAuthEntry) {
        throw new Error("LOBSTR Signer Extension does not support SEP-43 auth-entry signing.");
      }
      try {
        const res = await ext.signAuthEntry(authEntry, opts);
        if (typeof res === "string") {
          return { signedAuthEntry: res, signerAddress: opts?.address };
        }
        return {
          signedAuthEntry: res.signedAuthEntry,
          signerAddress: res.signerAddress ?? opts?.address,
        };
      } catch (err) {
        throw normalizeWalletError(err, id, "LOBSTR failed to sign authorization entry.");
      }
    },
  };
}

// ── Stellar Wallets Kit Bridge ───────────────────────────────────────────────

/**
 * Wrap a `StellarWalletsKit` instance (or any SEP-43 compatible kit) as a
 * MindVault `WalletAdapter`.
 */
export function createStellarWalletsKitAdapter(
  kit: StellarWalletsKitLike,
  meta: {
    id: WalletId;
    name: string;
    description: string;
    installUrl: string;
    kitWalletId?: string;
    isAvailable?: () => Promise<boolean>;
  },
): WalletAdapter {
  const selectKitWallet = () => {
    if (kit.setWallet) {
      kit.setWallet(meta.kitWalletId ?? meta.id);
    }
  };

  return {
    id: meta.id,
    name: meta.name,
    description: meta.description,
    installUrl: meta.installUrl,
    supportsAuthEntry: typeof kit.signAuthEntry === "function",

    async isAvailable(): Promise<boolean> {
      if (meta.isAvailable) return meta.isAvailable();
      return true;
    },

    async connect(): Promise<WalletConnectionResult> {
      try {
        selectKitWallet();
        const { address } = await kit.getAddress();
        if (!address) throw new Error(`Could not retrieve public key from ${meta.name}.`);
        const net = kit.getNetwork ? await kit.getNetwork().catch(() => null) : null;
        return { address, networkPassphrase: net?.networkPassphrase };
      } catch (err) {
        throw normalizeWalletError(err, meta.id, `Failed to connect ${meta.name}.`);
      }
    },

    async getPublicKey(): Promise<string | null> {
      try {
        selectKitWallet();
        const { address } = await kit.getAddress();
        return address || null;
      } catch {
        return null;
      }
    },

    async getNetworkDetails(): Promise<WalletNetworkDetails | null> {
      if (!kit.getNetwork) return null;
      try {
        selectKitWallet();
        return await kit.getNetwork();
      } catch {
        return null;
      }
    },

    async signTransaction(
      xdr: string,
      opts?: SignTransactionOptions,
    ): Promise<SignTransactionResult> {
      try {
        selectKitWallet();
        return await kit.signTransaction(xdr, opts);
      } catch (err) {
        throw normalizeWalletError(err, meta.id, `${meta.name} failed to sign transaction.`);
      }
    },

    async signAuthEntry(
      authEntry: string,
      opts?: SignAuthEntryOptions,
    ): Promise<SignAuthEntryResult> {
      if (!kit.signAuthEntry) {
        throw new Error(`${meta.name} does not support SEP-43 auth-entry signing.`);
      }
      try {
        selectKitWallet();
        return await kit.signAuthEntry(authEntry, opts);
      } catch (err) {
        throw normalizeWalletError(
          err,
          meta.id,
          `${meta.name} failed to sign authorization entry.`,
        );
      }
    },
  };
}

// ── Adapter Registry & Active Adapter Singleton ──────────────────────────────

export function createDefaultWalletAdapters(): WalletAdapter[] {
  return [
    createFreighterAdapter(),
    createXBullAdapter(),
    createAlbedoAdapter(),
    createLobstrAdapter(),
  ];
}

let registeredAdapters: WalletAdapter[] = createDefaultWalletAdapters();
let activeAdapter: WalletAdapter | null = null;

export function getWalletAdapters(): readonly WalletAdapter[] {
  return registeredAdapters;
}

export function getWalletAdapter(id: WalletId): WalletAdapter | undefined {
  return registeredAdapters.find((a) => a.id === id);
}

export function registerWalletAdapter(adapter: WalletAdapter): void {
  const idx = registeredAdapters.findIndex((a) => a.id === adapter.id);
  if (idx >= 0) {
    registeredAdapters = [
      ...registeredAdapters.slice(0, idx),
      adapter,
      ...registeredAdapters.slice(idx + 1),
    ];
  } else {
    registeredAdapters = [...registeredAdapters, adapter];
  }
}

export function resetWalletAdapters(): void {
  registeredAdapters = createDefaultWalletAdapters();
  activeAdapter = null;
}

export function getActiveWalletAdapter(): WalletAdapter | null {
  return activeAdapter;
}

export function setActiveWalletAdapter(adapter: WalletAdapter | null): void {
  activeAdapter = adapter;
}
