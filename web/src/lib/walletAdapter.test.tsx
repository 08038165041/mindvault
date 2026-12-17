import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const freighterApiMocks = vi.hoisted(() => ({
  isConnected: vi.fn(),
  requestAccess: vi.fn(),
  getAddress: vi.fn(),
  getNetworkDetails: vi.fn(),
  signTransaction: vi.fn(),
  signAuthEntry: vi.fn(),
}));

vi.mock("@stellar/freighter-api", () => freighterApiMocks);

import {
  createAlbedoAdapter,
  createFreighterAdapter,
  createLobstrAdapter,
  createStellarWalletsKitAdapter,
  createXBullAdapter,
  getActiveWalletAdapter,
  resetWalletAdapters,
  WalletRejectedError,
  WalletUnavailableError,
  type WalletAdapter,
} from "./walletAdapter.js";
import { createWalletAdapterSigner } from "./x402Buy.js";
import {
  useWalletConnection,
  WALLET_ADAPTER_STORAGE_KEY,
  WALLET_ADDRESS_STORAGE_KEY,
} from "../hooks/useWalletConnection.js";
import { WalletButton } from "../components/WalletButton.js";

function clearWindowWallets() {
  delete (window as { freighterApi?: unknown }).freighterApi;
  delete (window as { xBullSDK?: unknown }).xBullSDK;
  delete (window as { albedo?: unknown }).albedo;
  delete (window as { lobstrSignerExtension?: unknown }).lobstrSignerExtension;
}

function makeMockAdapter(overrides: Partial<WalletAdapter> & { id: WalletAdapter["id"] }): WalletAdapter {
  return {
    id: overrides.id,
    name: overrides.name ?? overrides.id.toUpperCase(),
    description: overrides.description ?? `${overrides.id} test wallet`,
    installUrl: overrides.installUrl ?? `https://${overrides.id}.example.com`,
    supportsAuthEntry: true,
    isAvailable: vi.fn(async () => true),
    connect: vi.fn(async () => ({
      address: `G${overrides.id.toUpperCase()}00000000000000000000000000000000000000000000`,
      networkPassphrase: "Test SDF Network ; September 2015",
    })),
    disconnect: vi.fn(),
    getPublicKey: vi.fn(async () => null),
    getNetworkDetails: vi.fn(async () => ({
      network: "TESTNET",
      networkPassphrase: "Test SDF Network ; September 2015",
    })),
    signTransaction: vi.fn(async (xdr) => ({
      signedTxXdr: `signed:${overrides.id}:${xdr}`,
    })),
    signAuthEntry: vi.fn(async (entry) => ({
      signedAuthEntry: `auth:${overrides.id}:${entry}`,
    })),
    ...overrides,
  };
}

function WalletHarness({ adapters }: { adapters: WalletAdapter[] }) {
  const wallet = useWalletConnection(adapters);
  return (
    <div>
      <WalletButton wallet={wallet} />
      <div data-testid="wallet-status">{wallet.status}</div>
      <div data-testid="wallet-id">{wallet.walletId ?? "none"}</div>
      <div data-testid="wallet-address">{wallet.address ?? "none"}</div>
      <div data-testid="wallet-network">{wallet.networkPassphrase ?? "none"}</div>
    </div>
  );
}

describe("Multi-wallet adapter architecture (#368)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearWindowWallets();
    localStorage.clear();
    resetWalletAdapters();
  });

  afterEach(() => {
    clearWindowWallets();
    localStorage.clear();
    resetWalletAdapters();
  });

  it("supports existing Freighter users connecting and signing x402 SEP-43 payloads", async () => {
    window.freighterApi = {
      isConnected: vi.fn(async () => true),
      getPublicKey: vi.fn(async () => "GFREIGHTER_USER_ADDRESS_123456"),
      getNetworkDetails: vi.fn(async () => ({
        network: "TESTNET",
        networkPassphrase: "Test SDF Network ; September 2015",
      })),
      signTransaction: vi.fn(async (xdr) => `freighter-tx:${xdr}`),
      signAuthEntry: vi.fn(async (entry) => `freighter-auth:${entry}`),
    };

    const adapter = createFreighterAdapter();
    expect(await adapter.isAvailable()).toBe(true);

    const conn = await adapter.connect();
    expect(conn.address).toBe("GFREIGHTER_USER_ADDRESS_123456");
    expect(conn.networkPassphrase).toBe("Test SDF Network ; September 2015");

    const signer = createWalletAdapterSigner(
      adapter,
      conn.address,
      "Test SDF Network ; September 2015",
    );

    const authRes = await signer.signAuthEntry("entry-xdr");
    expect(authRes).toEqual({
      signedAuthEntry: "freighter-auth:entry-xdr",
      signerAddress: "GFREIGHTER_USER_ADDRESS_123456",
    });

    const txRes = await signer.signTransaction("tx-xdr");
    expect(txRes).toEqual({
      signedTxXdr: "freighter-tx:tx-xdr",
      signerAddress: "GFREIGHTER_USER_ADDRESS_123456",
    });
  });

  it("supports xBull, Albedo, LOBSTR, and Stellar Wallets Kit adapters via WalletAdapter", async () => {
    // xBull
    window.xBullSDK = {
      connect: vi.fn(async () => {}),
      getPublicKey: vi.fn(async () => "GXBULL_ADDR_0001"),
      sign: vi.fn(async ({ xdr }) => `xbull-signed:${xdr}`),
      signAuthEntry: vi.fn(async ({ authEntry }) => `xbull-auth:${authEntry}`),
    };
    const xbull = createXBullAdapter();
    expect((await xbull.connect()).address).toBe("GXBULL_ADDR_0001");
    expect((await xbull.signAuthEntry("e1")).signedAuthEntry).toBe("xbull-auth:e1");
    expect((await xbull.signTransaction("t1")).signedTxXdr).toBe("xbull-signed:t1");

    // Albedo
    window.albedo = {
      publicKey: vi.fn(async () => ({ pubkey: "GALBEDO_ADDR_0002" })),
      tx: vi.fn(async ({ xdr }) => ({ signed_envelope_xdr: `albedo-signed:${xdr}` })),
      signAuthEntry: vi.fn(async ({ authEntry }) => ({
        signedAuthEntry: `albedo-auth:${authEntry}`,
        signerAddress: "GALBEDO_ADDR_0002",
      })),
    };
    const albedo = createAlbedoAdapter();
    expect((await albedo.connect()).address).toBe("GALBEDO_ADDR_0002");
    expect((await albedo.signTransaction("t2")).signedTxXdr).toBe("albedo-signed:t2");

    // LOBSTR
    window.lobstrSignerExtension = {
      isConnected: vi.fn(async () => true),
      getPublicKey: vi.fn(async () => "GLOBSTR_ADDR_0003"),
      signTransaction: vi.fn(async (xdr) => `lobstr-signed:${xdr}`),
      signAuthEntry: vi.fn(async (entry) => `lobstr-auth:${entry}`),
    };
    const lobstr = createLobstrAdapter();
    expect((await lobstr.connect()).address).toBe("GLOBSTR_ADDR_0003");
    expect((await lobstr.signAuthEntry("e3")).signedAuthEntry).toBe("lobstr-auth:e3");

    // Stellar Wallets Kit bridge
    const kit = {
      setWallet: vi.fn(),
      getAddress: vi.fn(async () => ({ address: "GSWK_ADDR_0004" })),
      getNetwork: vi.fn(async () => ({
        network: "TESTNET",
        networkPassphrase: "Test SDF Network ; September 2015",
      })),
      signTransaction: vi.fn(async (xdr: string) => ({ signedTxXdr: `swk-tx:${xdr}` })),
      signAuthEntry: vi.fn(async (entry: string) => ({ signedAuthEntry: `swk-auth:${entry}` })),
    };
    const swkAdapter = createStellarWalletsKitAdapter(kit, {
      id: "xbull",
      name: "xBull (Kit)",
      description: "Via Stellar Wallets Kit",
      installUrl: "https://xbull.app/",
    });
    const swkConn = await swkAdapter.connect();
    expect(swkConn.address).toBe("GSWK_ADDR_0004");
    expect(kit.setWallet).toHaveBeenCalledWith("xbull");
    const signer = createWalletAdapterSigner(swkAdapter, swkConn.address, swkConn.networkPassphrase!);
    expect((await signer.signAuthEntry("e4")).signedAuthEntry).toBe("swk-auth:e4");
  });

  it("throws WalletUnavailableError with install URL when an extension is not installed", async () => {
    const xbull = createXBullAdapter();
    expect(await xbull.isAvailable()).toBe(false);
    await expect(xbull.connect()).rejects.toBeInstanceOf(WalletUnavailableError);

    const albedo = createAlbedoAdapter();
    expect(await albedo.isAvailable()).toBe(false);
    await expect(albedo.connect()).rejects.toMatchObject({
      name: "WalletUnavailableError",
      walletId: "albedo",
      installUrl: "https://albedo.link/",
    });

    const lobstr = createLobstrAdapter();
    expect(await lobstr.isAvailable()).toBe(false);
    await expect(lobstr.connect()).rejects.toMatchObject({
      name: "WalletUnavailableError",
      walletId: "lobstr",
      installUrl: "https://lobstr.co/",
    });
  });

  it("normalizes user signature rejection to WalletRejectedError across signAuthEntry and signTransaction", async () => {
    window.freighterApi = {
      isConnected: vi.fn(async () => true),
      getPublicKey: vi.fn(async () => "GFREIGHTER_ADDR"),
      signTransaction: vi.fn(async () => {
        throw new Error("User declined access");
      }),
      signAuthEntry: vi.fn(async () => ({
        signedAuthEntry: "",
        error: { message: "User rejected the request" },
      })),
    };

    const adapter = createFreighterAdapter();
    const signer = createWalletAdapterSigner(
      adapter,
      "GFREIGHTER_ADDR",
      "Test SDF Network ; September 2015",
    );

    await expect(signer.signTransaction("tx-xdr")).rejects.toBeInstanceOf(WalletRejectedError);
    await expect(signer.signAuthEntry("auth-xdr")).rejects.toBeInstanceOf(WalletRejectedError);
  });

  it("switches wallets cleanly via WalletButton modal without stale address or network state", async () => {
    const user = userEvent.setup();

    const freighterDisconnect = vi.fn();
    const freighterAdapter = makeMockAdapter({
      id: "freighter",
      name: "Freighter",
      connect: vi.fn(async () => ({
        address: "GFREIGHTER_ADDR_AAAA1111",
        networkPassphrase: "Test SDF Network ; September 2015",
      })),
      disconnect: freighterDisconnect,
    });

    const xbullAdapter = makeMockAdapter({
      id: "xbull",
      name: "xBull",
      connect: vi.fn(async () => ({
        address: "GXBULL_ADDR_BBBB2222",
        networkPassphrase: "Public Global Stellar Network ; September 2015",
      })),
    });

    const unavailableLobstr = makeMockAdapter({
      id: "lobstr",
      name: "LOBSTR",
      installUrl: "https://lobstr.co/",
      isAvailable: vi.fn(async () => false),
      connect: vi.fn(async () => {
        throw new WalletUnavailableError("lobstr", "LOBSTR", "https://lobstr.co/");
      }),
    });

    render(<WalletHarness adapters={[freighterAdapter, xbullAdapter, unavailableLobstr]} />);

    // 1. Open wallet selector and connect Freighter
    await user.click(screen.getByRole("button", { name: /connect wallet/i }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Freighter")).toBeInTheDocument();
    expect(within(dialog).getByText("xBull")).toBeInTheDocument();

    // Unavailable wallet shows install link
    const installLink = await within(dialog).findByRole("link", { name: /install lobstr/i });
    expect(installLink).toHaveAttribute("href", "https://lobstr.co/");

    const freighterItem = within(dialog).getByText("Freighter").closest("li")!;
    await user.click(within(freighterItem).getByRole("button", { name: /^connect$/i }));

    await waitFor(() => {
      expect(screen.getByTestId("wallet-status")).toHaveTextContent("connected");
    });
    expect(screen.getByTestId("wallet-id")).toHaveTextContent("freighter");
    expect(screen.getByTestId("wallet-address")).toHaveTextContent("GFREIGHTER_ADDR_AAAA1111");
    expect(screen.getByTestId("wallet-network")).toHaveTextContent(
      "Test SDF Network ; September 2015",
    );
    expect(localStorage.getItem(WALLET_ADAPTER_STORAGE_KEY)).toBe("freighter");
    expect(localStorage.getItem(WALLET_ADDRESS_STORAGE_KEY)).toBe("GFREIGHTER_ADDR_AAAA1111");
    expect(getActiveWalletAdapter()?.id).toBe("freighter");

    // 2. Switch cleanly to xBull — previous adapter disconnects and network + address update with zero stale state
    await user.click(screen.getByRole("button", { name: /switch wallet/i }));
    const switchDialog = screen.getByRole("dialog");
    const xbullItem = within(switchDialog).getByText("xBull").closest("li")!;
    await user.click(within(xbullItem).getByRole("button", { name: /^connect$/i }));

    await waitFor(() => {
      expect(screen.getByTestId("wallet-id")).toHaveTextContent("xbull");
    });
    expect(freighterDisconnect).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("wallet-address")).toHaveTextContent("GXBULL_ADDR_BBBB2222");
    expect(screen.getByTestId("wallet-network")).toHaveTextContent(
      "Public Global Stellar Network ; September 2015",
    );
    expect(localStorage.getItem(WALLET_ADAPTER_STORAGE_KEY)).toBe("xbull");
    expect(localStorage.getItem(WALLET_ADDRESS_STORAGE_KEY)).toBe("GXBULL_ADDR_BBBB2222");
    expect(getActiveWalletAdapter()?.id).toBe("xbull");

    // 3. Switching to an unavailable wallet clears previous address & network state and shows error alert
    await user.click(screen.getByRole("button", { name: /switch wallet/i }));
    const failDialog = screen.getByRole("dialog");
    const lobstrItem = within(failDialog).getByText("LOBSTR").closest("li")!;
    await user.click(within(lobstrItem).getByRole("button", { name: /^connect$/i }));

    await waitFor(() => {
      expect(screen.getByTestId("wallet-status")).toHaveTextContent("error");
    });
    expect(screen.getByTestId("wallet-address")).toHaveTextContent("none");
    expect(screen.getByTestId("wallet-network")).toHaveTextContent("none");
    expect(screen.getByRole("alert")).toHaveTextContent(/LOBSTR wallet not found/i);
  });

  it("restores persisted last-used wallet adapter session on mount", async () => {
    localStorage.setItem(WALLET_ADAPTER_STORAGE_KEY, "xbull");
    localStorage.setItem(WALLET_ADDRESS_STORAGE_KEY, "GXBULL_PERSISTED_9999");

    const xbullAdapter = makeMockAdapter({
      id: "xbull",
      name: "xBull",
      isAvailable: vi.fn(async () => true),
      getPublicKey: vi.fn(async () => "GXBULL_PERSISTED_9999"),
      getNetworkDetails: vi.fn(async () => ({
        networkPassphrase: "Test SDF Network ; September 2015",
      })),
    });

    render(<WalletHarness adapters={[xbullAdapter]} />);

    await waitFor(() => {
      expect(screen.getByTestId("wallet-status")).toHaveTextContent("connected");
    });
    expect(screen.getByTestId("wallet-id")).toHaveTextContent("xbull");
    expect(screen.getByTestId("wallet-address")).toHaveTextContent("GXBULL_PERSISTED_9999");
  });
});
