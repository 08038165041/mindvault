export interface FreighterWindowApi {
  signTransaction: (
    xdr: string,
    options: { networkPassphrase: string; address?: string },
  ) => Promise<string | { signedTxXdr: string; signerAddress?: string; error?: unknown }>;
  signAuthEntry?: (
    authEntry: string,
    options?: { networkPassphrase?: string; address?: string },
  ) => Promise<string | { signedAuthEntry: string; signerAddress?: string; error?: unknown }>;
  isConnected: () => Promise<boolean | { isConnected: boolean }>;
  getPublicKey: () => Promise<string>;
  getNetworkDetails?: () => Promise<{
    network?: string;
    networkPassphrase?: string;
    error?: unknown;
  }>;
}

export interface XBullWindowSdk {
  connect: (opts?: { canRequestPublicKey?: boolean; canRequestSign?: boolean }) => Promise<void>;
  getPublicKey: () => Promise<string>;
  sign: (opts: { xdr: string; network?: string; publicKey?: string }) => Promise<string>;
  signAuthEntry?: (opts: {
    authEntry: string;
    networkPassphrase?: string;
    publicKey?: string;
  }) => Promise<string | { signedAuthEntry: string; signerAddress?: string }>;
  closeConnections?: () => Promise<void> | void;
}

export interface AlbedoWindowApi {
  publicKey: (opts?: { token?: string }) => Promise<{ pubkey: string; signed_message?: string }>;
  tx: (opts: {
    xdr: string;
    network?: "testnet" | "public" | string;
    pubkey?: string;
    submit?: boolean;
  }) => Promise<{ signed_envelope_xdr: string; pubkey?: string }>;
  signAuthEntry?: (opts: {
    authEntry: string;
    network?: string;
    pubkey?: string;
  }) => Promise<{ signedAuthEntry: string; signerAddress?: string }>;
}

export interface LobstrSignerWindowApi {
  isConnected: () => Promise<boolean>;
  getPublicKey: () => Promise<string>;
  signTransaction: (xdr: string) => Promise<string>;
  signAuthEntry?: (
    authEntry: string,
    opts?: { networkPassphrase?: string; address?: string },
  ) => Promise<string | { signedAuthEntry: string; signerAddress?: string }>;
}

declare global {
  interface Window {
    freighterApi?: FreighterWindowApi;
    xBullSDK?: XBullWindowSdk;
    albedo?: AlbedoWindowApi;
    lobstrSignerExtension?: LobstrSignerWindowApi;
  }
}

export {};
