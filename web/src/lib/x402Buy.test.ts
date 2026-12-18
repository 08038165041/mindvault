import { describe, it, expect, vi, beforeEach } from "vitest";
import { networks } from "@mindvault/registry-client";

// Mutable handles so each test controls paidFetch and Freighter API responses.
const paidFetch = vi.fn();
const mockSignAuthEntry = vi.fn();
const mockSignTransaction = vi.fn();
const mockGetNetworkDetails = vi.fn();
const mockGetAddress = vi.fn();

vi.mock("@stellar/freighter-api", () => ({
  signAuthEntry: (...args: unknown[]) => mockSignAuthEntry(...args),
  signTransaction: (...args: unknown[]) => mockSignTransaction(...args),
  getNetworkDetails: (...args: unknown[]) => mockGetNetworkDetails(...args),
  getAddress: (...args: unknown[]) => mockGetAddress(...args),
}));

vi.mock("@x402/stellar/exact/client", () => ({
  ExactStellarScheme: class {},
}));

vi.mock("@x402/fetch", () => ({
  wrapFetchWithPayment: () => paidFetch,
  x402Client: class {
    register() {
      return this;
    }
  },
  decodePaymentResponseHeader: (h: string) => JSON.parse(h),
}));

import {
  createFreighterSigner,
  expectedNetworkPassphrase,
  isPurchaseInFlight,
  PurchaseError,
  purchaseResource,
  verifyFreighterStateBeforeSign,
  type PurchasePhase,
} from "./x402Buy.js";

function response(
  body: unknown,
  { ok = true, status = 200, headers = {} as Record<string, string> } = {},
): Response {
  const h = new Headers({ "content-type": "application/json", ...headers });
  return {
    ok,
    status,
    headers: h,
    json: () => Promise.resolve(body),
    blob: () => Promise.resolve(new Blob([JSON.stringify(body)])),
  } as unknown as Response;
}

describe("purchaseResource (#219, #369)", () => {
  beforeEach(() => {
    paidFetch.mockReset();
    mockSignAuthEntry.mockReset();
    mockSignTransaction.mockReset();
    mockGetNetworkDetails.mockReset();
    mockGetAddress.mockReset();

    mockGetNetworkDetails.mockResolvedValue({
      networkPassphrase: networks.testnet.networkPassphrase,
    });
    mockGetAddress.mockResolvedValue({ address: "GBUYER" });
  });

  it("returns link url, receipt, settlement tx hash, and emits phases on success", async () => {
    const receipt = { paymentId: "p1", amount: "0.50", currency: "USDC" };
    const phases: PurchasePhase[] = [];
    paidFetch.mockResolvedValue(
      response(
        { url: "https://example.com/data", receipt },
        { headers: { "x-payment-response": JSON.stringify({ transaction: "abc123" }) } },
      ),
    );

    const result = await purchaseResource("https://api/resources/r1", "GBUYER", {
      onPhaseChange: (p) => phases.push(p),
    });

    expect(result.url).toBe("https://example.com/data");
    expect(result.receipt).toEqual(receipt);
    expect(result.txHash).toBe("abc123");
    expect(result.explorerUrl).toContain("abc123");
    expect(phases).toEqual(["requesting_402", "settled"]);
  });

  it("succeeds without an explorer link when no tx hash is present", async () => {
    paidFetch.mockResolvedValue(response({ url: "https://example.com/data" }));

    const result = await purchaseResource("https://api/resources/r1", "GBUYER");

    expect(result.url).toBe("https://example.com/data");
    expect(result.txHash).toBeUndefined();
    expect(result.explorerUrl).toBeUndefined();
  });

  it("throws an actionable PurchaseError with the HTTP status on failure", async () => {
    paidFetch.mockResolvedValue(
      response({ error: "insufficient funds" }, { ok: false, status: 402 }),
    );

    await expect(purchaseResource("https://api/resources/r1", "GBUYER")).rejects.toMatchObject({
      name: "PurchaseError",
      status: 402,
      message: "insufficient funds",
    });
  });

  it("wraps signing/build failures as a PurchaseError", async () => {
    paidFetch.mockRejectedValue(new Error("User declined access"));

    const err = await purchaseResource("https://api/resources/r1", "GBUYER").catch((e) => e);
    expect(err).toBeInstanceOf(PurchaseError);
    expect(err.message).toBe("User declined access");
  });

  it("accepts a custom WalletAdapter implementing signAuthEntry and signTransaction", async () => {
    paidFetch.mockResolvedValue(response({ url: "https://example.com/custom-wallet" }));

    const customAdapter = {
      signAuthEntry: vi.fn(async (entry: string) => ({
        signedAuthEntry: `signed-entry-${entry}`,
        signerAddress: "GCUSTOM_WALLET",
      })),
      signTransaction: vi.fn(async (xdr: string) => ({
        signedTxXdr: `signed-tx-${xdr}`,
        signerAddress: "GCUSTOM_WALLET",
      })),
    };

    const result = await purchaseResource(
      "https://api/resources/r1",
      "GCUSTOM_WALLET",
      customAdapter,
    );

    expect(result.url).toBe("https://example.com/custom-wallet");
  });

  it("exposes the expected network passphrase for the preflight check", () => {
  it("aborts immediately when passed an already-aborted AbortSignal", async () => {
    const controller = new AbortController();
    controller.abort();

    const err = await purchaseResource("https://api/resources/r1", "GBUYER", {
      signal: controller.signal,
    }).catch((e) => e);

    expect(err).toBeInstanceOf(PurchaseError);
    expect(err.code).toBe("ABORTED");
    expect(paidFetch).not.toHaveBeenCalled();
  });

  it("propagates AbortError from fetch as ABORTED PurchaseError", async () => {
    const controller = new AbortController();
    paidFetch.mockImplementation(() => {
      controller.abort();
      const abortErr = new DOMException("Aborted", "AbortError");
      return Promise.reject(abortErr);
    });

    const err = await purchaseResource("https://api/resources/r1", "GBUYER", {
      signal: controller.signal,
    }).catch((e) => e);

    expect(err).toBeInstanceOf(PurchaseError);
    expect(err.code).toBe("ABORTED");
  });

  it("exposes the expected network passphrase and in-flight phase helper", () => {
    // Defaults to testnet when VITE_STELLAR_NETWORK is unset.
    expect(expectedNetworkPassphrase()).toContain("Test");
    expect(isPurchaseInFlight("idle")).toBe(false);
    expect(isPurchaseInFlight("requesting_402")).toBe(true);
    expect(isPurchaseInFlight("awaiting_signature")).toBe(true);
    expect(isPurchaseInFlight("settling")).toBe(true);
    expect(isPurchaseInFlight("settled")).toBe(false);
    expect(isPurchaseInFlight("failed")).toBe(false);
  });
});

describe("createFreighterSigner & pre-sign network/wallet verification (#369)", () => {
  beforeEach(() => {
    mockSignAuthEntry.mockReset();
    mockSignTransaction.mockReset();
    mockGetNetworkDetails.mockReset();
    mockGetAddress.mockReset();
  });

  it("aborts signAuthEntry with NETWORK_MISMATCH if Freighter switched from testnet to mainnet", async () => {
    mockGetNetworkDetails.mockResolvedValue({
      networkPassphrase: networks.mainnet.networkPassphrase,
    });
    mockGetAddress.mockResolvedValue({ address: "GBUYER" });

    const signer = createFreighterSigner("GBUYER", networks.testnet.networkPassphrase);
    const err = await signer.signAuthEntry("AAAA").catch((e) => e);

    expect(err).toBeInstanceOf(PurchaseError);
    expect(err.code).toBe("NETWORK_MISMATCH");
    expect(err.message).toMatch(/Stellar Mainnet.*Stellar Testnet/i);
    expect(mockSignAuthEntry).not.toHaveBeenCalled();
  });

  it("aborts signTransaction with NETWORK_MISMATCH if Freighter switched from testnet to mainnet", async () => {
    mockGetNetworkDetails.mockResolvedValue({
      networkPassphrase: networks.mainnet.networkPassphrase,
    });
    mockGetAddress.mockResolvedValue({ address: "GBUYER" });

    const signer = createFreighterSigner("GBUYER", networks.testnet.networkPassphrase);
    const err = await signer.signTransaction("TX_XDR").catch((e) => e);

    expect(err).toBeInstanceOf(PurchaseError);
    expect(err.code).toBe("NETWORK_MISMATCH");
    expect(err.message).toMatch(/Switch Freighter to Stellar Testnet/i);
    expect(mockSignTransaction).not.toHaveBeenCalled();
  });

  it("aborts signing with WALLET_MISMATCH if Freighter active account changed mid-flight", async () => {
    mockGetNetworkDetails.mockResolvedValue({
      networkPassphrase: networks.testnet.networkPassphrase,
    });
    mockGetAddress.mockResolvedValue({ address: "GOTHER_ACCOUNT" });

    const err = await verifyFreighterStateBeforeSign(
      "GBUYER",
      networks.testnet.networkPassphrase,
    ).catch((e) => e);

    expect(err).toBeInstanceOf(PurchaseError);
    expect(err.code).toBe("WALLET_MISMATCH");
  });

  it("transitions awaiting_signature -> settling when signAuthEntry succeeds on matching network", async () => {
    mockGetNetworkDetails.mockResolvedValue({
      networkPassphrase: networks.testnet.networkPassphrase,
    });
    mockGetAddress.mockResolvedValue({ address: "GBUYER" });
    mockSignAuthEntry.mockResolvedValue({
      signedAuthEntry: "SIGNED_ENTRY",
      signerAddress: "GBUYER",
    });

    const phases: PurchasePhase[] = [];
    const signer = createFreighterSigner("GBUYER", networks.testnet.networkPassphrase, {
      onPhaseChange: (p) => phases.push(p),
    });

    const signed = await signer.signAuthEntry("AUTH_XDR");

    expect(signed).toEqual({ signedAuthEntry: "SIGNED_ENTRY", signerAddress: "GBUYER" });
    expect(phases).toEqual(["awaiting_signature", "settling"]);
    expect(mockSignAuthEntry).toHaveBeenCalledTimes(1);
  });

  it("aborts if AbortController fires while awaiting Freighter signature", async () => {
    mockGetNetworkDetails.mockResolvedValue({
      networkPassphrase: networks.testnet.networkPassphrase,
    });
    mockGetAddress.mockResolvedValue({ address: "GBUYER" });

    const controller = new AbortController();
    mockSignAuthEntry.mockImplementation(async () => {
      controller.abort();
      return { signedAuthEntry: "SIGNED_ENTRY", signerAddress: "GBUYER" };
    });

    const signer = createFreighterSigner("GBUYER", networks.testnet.networkPassphrase, {
      signal: controller.signal,
    });

    const err = await signer.signAuthEntry("AUTH_XDR").catch((e) => e);
    expect(err).toBeInstanceOf(PurchaseError);
    expect(err.code).toBe("ABORTED");
  });
});
