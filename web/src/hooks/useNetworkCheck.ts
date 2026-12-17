import { getActiveWalletAdapter, type WalletAdapter } from "../lib/walletAdapter.js";

/**
 * Checks that the connected wallet's active network matches the passphrase the
 * server returned. Returns a warning string when they differ, or null when they
 * match (or when the wallet does not expose network details).
 */
export async function checkNetwork(
  expectedPassphrase: string,
  adapter?: WalletAdapter | null,
): Promise<string | null> {
  const active = adapter ?? getActiveWalletAdapter();

  let actual: string | undefined;
  let walletName = active?.name ?? "Freighter";

  if (active) {
    if (!active.getNetworkDetails) return null;
    try {
      const details = await active.getNetworkDetails();
      actual = details?.networkPassphrase;
    } catch {
      return null;
    }
  } else {
    try {
      const freighter = await import("@stellar/freighter-api");
      const result = await freighter.getNetworkDetails();
      if ("error" in result && result.error) return null; // can't check — let signing handle it
      actual = (result as any).networkPassphrase ?? (result as any).result?.networkPassphrase;
    } catch {
      return null;
    }
  }

  if (!actual || actual === expectedPassphrase) return null;
  const label = expectedPassphrase.includes("Test")
    ? "Stellar Testnet"
    : expectedPassphrase.includes("Public")
      ? "Stellar Mainnet"
      : expectedPassphrase;
  return `Network mismatch: your wallet is on a different network. Switch ${walletName} to ${label} before signing.`;
}
