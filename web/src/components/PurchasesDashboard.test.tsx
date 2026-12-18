import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { PurchasesDashboard, buildPurchasesCsv } from "./PurchasesDashboard.js";
import type { PaymentReceipt } from "../api/payments.js";
import { sanitizeCsvCell } from "../lib/csvExport.js";
import {
  canonicalReceiptPayload,
  computeReceiptHash,
  isValidStellarAddress,
  verifyReceiptOffline,
} from "../lib/receiptVerification.js";

const mockFetchBuyerPayments = vi.fn();

vi.mock("../api/payments.js", () => ({
  fetchBuyerPayments: (...args: unknown[]) => mockFetchBuyerPayments(...args),
}));

const PAYER_KP = Keypair.random();
const RECIPIENT_KP = Keypair.random();
const SIGNER_KP = Keypair.random();

function makeReceipt(overrides: Partial<PaymentReceipt> = {}): PaymentReceipt {
  return {
    id: "pay_001",
    resourceId: "res_alpha_123456",
    resourceTitle: "Stellar Trading Signals",
    amount: "2.50",
    currency: "USDC",
    payerAddress: PAYER_KP.publicKey(),
    recipientAddress: RECIPIENT_KP.publicKey(),
    paidAt: "2026-04-15T12:00:00.000Z",
    txHash: "a1b2c3d4e5f60708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20",
    ...overrides,
  };
}

function signReceipt(receipt: PaymentReceipt, signer: Keypair): PaymentReceipt {
  const payload = canonicalReceiptPayload(receipt);
  const encoded = new TextEncoder().encode(payload);
  const maybeBuffer = (
    globalThis as unknown as { Buffer?: { from: (bytes: Uint8Array) => Uint8Array } }
  ).Buffer;
  const sig = signer.sign((maybeBuffer ? maybeBuffer.from(encoded) : encoded) as never);
  const sigHex = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return {
    ...receipt,
    signerPublicKey: signer.publicKey(),
    signature: sigHex,
  };
}

describe("CSV formula sanitization (#374)", () => {
  it("neutralizes spreadsheet formula prefixes (=, +, -, @, tab, CR)", () => {
    expect(sanitizeCsvCell("=CMD|' /C calc'!A0")).toBe("'=CMD|' /C calc'!A0");
    expect(sanitizeCsvCell("+1+1")).toBe("'+1+1");
    expect(sanitizeCsvCell("-100")).toBe("'-100");
    expect(sanitizeCsvCell("@SUM(A1:A2)")).toBe("'@SUM(A1:A2)");
    expect(sanitizeCsvCell("\t=1+1")).toBe("'\t=1+1");
    expect(sanitizeCsvCell("  =HYPERLINK(\"http://evil\")")).toBe(
      "\"'  =HYPERLINK(\"\"http://evil\"\")\"",
    );
    expect(sanitizeCsvCell("safe-value")).toBe("safe-value");
  });

  it("produces formula-safe CSV from purchase receipts", () => {
    const csv = buildPurchasesCsv([
      makeReceipt({
        id: "=EVIL()",
        resourceId: "+res_1",
        amount: "1.25",
        txHash: "@txhash",
      }),
    ]);

    const lines = csv.split("\r\n");
    expect(lines[0]).toContain("Receipt ID,Resource ID,Amount (USDC)");
    expect(lines[1]).toContain("'=EVIL(),'+res_1,1.25");
    expect(lines[1]).toContain("'@txhash");
  });
});

describe("Offline cryptographic receipt verification (#374)", () => {
  it("validates Stellar StrKey addresses offline", () => {
    expect(isValidStellarAddress(PAYER_KP.publicKey())).toBe(true);
    expect(isValidStellarAddress("GINVALID_ADDRESS")).toBe(false);
    // Flip last character to break CRC16-XModem checksum
    const corrupted =
      PAYER_KP.publicKey().slice(0, -1) +
      (PAYER_KP.publicKey().endsWith("A") ? "B" : "A");
    expect(isValidStellarAddress(corrupted)).toBe(false);
  });

  it("marks validly signed receipts with matching payload hash as verified", async () => {
    const base = makeReceipt();
    const hash = await computeReceiptHash(base);
    const signed = signReceipt({ ...base, payloadHash: hash }, SIGNER_KP);

    const result = await verifyReceiptOffline(signed);
    expect(result.status).toBe("verified");
    expect(result.addressesValid).toBe(true);
    expect(result.hashMatches).toBe(true);
    expect(result.signatureValid).toBe(true);
  });

  it("detects tampered receipts when payload is altered after signing", async () => {
    const signed = signReceipt(makeReceipt(), SIGNER_KP);
    const tampered = { ...signed, amount: "999.00" };

    const result = await verifyReceiptOffline(tampered);
    expect(result.status).toBe("tampered");
    expect(result.signatureValid).toBe(false);
  });

  it("reports unsigned status when no cryptographic signature is attached", async () => {
    const unsigned = makeReceipt();
    const result = await verifyReceiptOffline(unsigned);
    expect(result.status).toBe("unsigned");
    expect(result.addressesValid).toBe(true);
    expect(result.signatureValid).toBeNull();
  });
});

describe("PurchasesDashboard & ReceiptDetailDrawer (#374)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("shows loading skeleton while fetching and empty state when no purchases exist", async () => {
    let resolveFetch!: (rows: PaymentReceipt[]) => void;
    mockFetchBuyerPayments.mockImplementation(
      () =>
        new Promise<PaymentReceipt[]>((resolve) => {
          resolveFetch = resolve;
        }),
    );

    render(<PurchasesDashboard initialWallet={PAYER_KP.publicKey()} />);

    expect(screen.getByTestId("purchases-loading-skeleton")).toHaveAttribute("aria-busy", "true");

    resolveFetch([]);

    await waitFor(() => {
      expect(screen.getByText(/no purchases found for this address/i)).toBeInTheDocument();
    });
  });

  it("shows error state with Retry button and recovers on retry", async () => {
    mockFetchBuyerPayments.mockRejectedValueOnce(new Error("Network offline"));

    const user = userEvent.setup();
    render(<PurchasesDashboard initialWallet={PAYER_KP.publicKey()} />);

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("Network offline");
    });

    mockFetchBuyerPayments.mockResolvedValueOnce([makeReceipt()]);
    await user.click(screen.getByRole("button", { name: /retry/i }));

    await waitFor(() => {
      expect(screen.getByText("Stellar Trading Signals")).toBeInTheDocument();
    });
  });

  it("opens ReceiptDetailDrawer with ExplorerLink, details, and verified signature badge", async () => {
    const signed = signReceipt(makeReceipt(), SIGNER_KP);
    mockFetchBuyerPayments.mockResolvedValue([signed]);

    const user = userEvent.setup();
    render(<PurchasesDashboard initialWallet={PAYER_KP.publicKey()} />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /inspect receipt/i })).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: /inspect receipt/i }));

    const drawer = screen.getByRole("dialog", { name: /payment receipt/i });
    expect(drawer).toBeInTheDocument();

    await waitFor(() => {
      const badge = within(drawer).getByTestId("verification-badge");
      expect(badge).toHaveAttribute("data-status", "verified");
      expect(badge).toHaveTextContent(/cryptographically verified/i);
    });

    // Transaction hash ExplorerLink + payer/recipient + amount
    const txLink = within(drawer).getByRole("link", { name: new RegExp(signed.txHash!) });
    expect(txLink).toHaveAttribute("href", expect.stringContaining(`/tx/${signed.txHash}`));
    expect(within(drawer).getByText("2.50 USDC")).toBeInTheDocument();
    expect(within(drawer).getByText(new RegExp(signed.payerAddress))).toBeInTheDocument();
    expect(within(drawer).getByText(new RegExp(signed.recipientAddress))).toBeInTheDocument();

    // Closes via Escape key
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /payment receipt/i })).not.toBeInTheDocument();
    });
  });

  it("supports filtering and pagination across purchase history", async () => {
    const rows = [
      makeReceipt({ id: "pay_1", resourceId: "res_alpha", resourceTitle: "Alpha Guide" }),
      makeReceipt({ id: "pay_2", resourceId: "res_beta", resourceTitle: "Beta Dataset" }),
      makeReceipt({ id: "pay_3", resourceId: "res_gamma", resourceTitle: "Gamma Model" }),
    ];
    mockFetchBuyerPayments.mockResolvedValue(rows);

    const user = userEvent.setup();
    render(<PurchasesDashboard initialWallet={PAYER_KP.publicKey()} pageSize={2} />);

    await waitFor(() => {
      expect(screen.getByText("Alpha Guide")).toBeInTheDocument();
      expect(screen.getByText("Beta Dataset")).toBeInTheDocument();
    });
    expect(screen.queryByText("Gamma Model")).not.toBeInTheDocument();
    expect(screen.getByText("Page 1 of 2")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByText("Gamma Model")).toBeInTheDocument();
    expect(screen.getByText("Page 2 of 2")).toBeInTheDocument();

    // Filter down to Beta Dataset
    await user.type(screen.getByLabelText(/filter purchases/i), "Beta");
    expect(screen.getByText("Beta Dataset")).toBeInTheDocument();
    expect(screen.queryByText("Alpha Guide")).not.toBeInTheDocument();
    expect(screen.queryByText("Gamma Model")).not.toBeInTheDocument();

    // No-match filter displays clear-filter button
    await user.clear(screen.getByLabelText(/filter purchases/i));
    await user.type(screen.getByLabelText(/filter purchases/i), "NonExistent");
    expect(screen.getByText(/no purchases match/i)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /clear filter/i }));
    expect(screen.getByText("Alpha Guide")).toBeInTheDocument();
  });

  it("exports filtered purchase history as JSON and CSV", async () => {
    const createObjectUrlSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:mock");
    const revokeObjectUrlSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    mockFetchBuyerPayments.mockResolvedValue([makeReceipt()]);

    const user = userEvent.setup();
    render(<PurchasesDashboard initialWallet={PAYER_KP.publicKey()} />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /export csv/i })).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: /export csv/i }));
    await user.click(screen.getByRole("button", { name: /export json/i }));

    expect(createObjectUrlSpy).toHaveBeenCalledTimes(2);
    expect(clickSpy).toHaveBeenCalledTimes(2);
    expect(revokeObjectUrlSpy).toHaveBeenCalledTimes(2);

    createObjectUrlSpy.mockRestore();
    revokeObjectUrlSpy.mockRestore();
    clickSpy.mockRestore();
  });
});
