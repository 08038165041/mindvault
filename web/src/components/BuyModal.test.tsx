import React from "react";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { BuyModal } from "./BuyModal.js";
import {
  canTransitionBuyStatus,
  useBuyResource,
  type BuyState,
} from "../hooks/useBuyResource.js";
import { PurchaseError, type PurchasePhase, type PurchaseResult } from "../lib/x402Buy.js";

const mockCheckNetwork = vi.fn();
const mockPurchaseResource = vi.fn();

vi.mock("../hooks/useNetworkCheck.js", () => ({
  checkNetwork: (...args: unknown[]) => mockCheckNetwork(...args),
}));

vi.mock("../lib/x402Buy.js", async () => {
  const actual = await vi.importActual<typeof import("../lib/x402Buy.js")>("../lib/x402Buy.js");
  return {
    ...actual,
    purchaseResource: (...args: unknown[]) => mockPurchaseResource(...args),
  };
});

const defaultProps = {
  resourceTitle: "Premium Dataset",
  price: "1.50",
  recipient: "GBUYER1234567890",
  accessUrl: "https://api.example.com/resources/abc",
  onClose: vi.fn(),
  onCopyUrl: vi.fn(),
};

describe("BuyModal & useBuyResource (#219, #369)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCheckNetwork.mockResolvedValue(null);
  });

  it("renders confirm step with resource details and disabled pay without wallet", () => {
    render(<BuyModal {...defaultProps} walletAddress={null} />);

    expect(screen.getByRole("dialog")).toHaveAttribute("aria-modal", "true");
    expect(screen.getByRole("heading", { name: /buy resource/i })).toBeInTheDocument();
    expect(screen.getByText("Premium Dataset")).toBeInTheDocument();
    expect(screen.getByText("1.50 USDC")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /pay 1\.50 usdc/i })).toBeDisabled();
    expect(screen.getByText(/connect your (freighter|stellar) wallet/i)).toBeInTheDocument();
  });

  it("rapid double-clicking the Buy button triggers only one 402 + signing flow", async () => {
    let resolvePurchase!: (val: PurchaseResult) => void;
    mockPurchaseResource.mockImplementation(
      (_url: string, _addr: string, opts?: { onPhaseChange?: (p: PurchasePhase) => void }) => {
        opts?.onPhaseChange?.("requesting_402");
        return new Promise<PurchaseResult>((resolve) => {
          resolvePurchase = resolve;
        });
      },
    );

    render(<BuyModal {...defaultProps} walletAddress="GWALLET123" />);

    const payBtn = screen.getByRole("button", { name: /pay 1\.50 usdc/i });
    fireEvent.click(payBtn);
    fireEvent.click(payBtn);

    await waitFor(() => {
      expect(mockPurchaseResource).toHaveBeenCalledTimes(1);
    });
    expect(mockCheckNetwork).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("status")).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("status")).toHaveAttribute("data-phase", "requesting_402");

    await act(async () => {
      resolvePurchase({
        url: "https://example.com/resource",
        explorerUrl: "https://stellar.expert/explorer/testnet/tx/abc",
      });
    });

    await waitFor(() => {
      expect(screen.getByText(/payment successful/i)).toBeInTheDocument();
    });
  });

  it("walks through requesting_402 -> awaiting_signature -> settling -> settled and blocks close while signing", async () => {
    let emitPhase!: (phase: PurchasePhase) => void;
    let resolvePurchase!: (val: PurchaseResult) => void;

    mockPurchaseResource.mockImplementation(
      (_url: string, _addr: string, opts?: { onPhaseChange?: (p: PurchasePhase) => void }) => {
        emitPhase = (p) => opts?.onPhaseChange?.(p);
        emitPhase("requesting_402");
        return new Promise<PurchaseResult>((resolve) => {
          resolvePurchase = resolve;
        });
      },
    );

    const user = userEvent.setup();
    render(<BuyModal {...defaultProps} walletAddress="GWALLET123" />);

    await user.click(screen.getByRole("button", { name: /pay 1\.50 usdc/i }));
    await waitFor(() => {
      expect(screen.getByText(/requesting x402 payment challenge/i)).toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: "Close" })).toBeDisabled();

    await act(async () => {
      emitPhase("awaiting_signature");
    });
    expect(screen.getByText(/approve the usdc authorization in freighter/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Close" })).toBeDisabled();

    // Escape should not close while awaiting signature
    await user.keyboard("{Escape}");
    expect(defaultProps.onClose).not.toHaveBeenCalled();

    await act(async () => {
      emitPhase("settling");
    });
    expect(screen.getByText(/waiting for stellar settlement/i)).toBeInTheDocument();

    await act(async () => {
      resolvePurchase({
        url: "https://example.com/resource",
        explorerUrl: "https://stellar.expert/explorer/testnet/tx/abc",
      });
    });

    await waitFor(() => {
      expect(screen.getByText(/payment successful/i)).toBeInTheDocument();
    });
    expect(screen.getByRole("link", { name: /open resource/i })).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: /view transaction on stellar explorer/i }),
    ).toHaveAttribute("href", "https://stellar.expert/explorer/testnet/tx/abc");
  });

  it("surfaces clear recovery instructions if user attempts to close mid-settlement", async () => {
    let emitPhase!: (phase: PurchasePhase) => void;
    let capturedSignal: AbortSignal | undefined;

    mockPurchaseResource.mockImplementation(
      (
        _url: string,
        _addr: string,
        opts?: { signal?: AbortSignal; onPhaseChange?: (p: PurchasePhase) => void },
      ) => {
        capturedSignal = opts?.signal;
        emitPhase = (p) => opts?.onPhaseChange?.(p);
        emitPhase("requesting_402");
        return new Promise<PurchaseResult>(() => {
          // Intentionally unresolved to simulate long-running settlement.
        });
      },
    );

    const user = userEvent.setup();
    render(<BuyModal {...defaultProps} walletAddress="GWALLET123" />);

    await user.click(screen.getByRole("button", { name: /pay 1\.50 usdc/i }));
    await waitFor(() => expect(mockPurchaseResource).toHaveBeenCalledTimes(1));

    await act(async () => {
      emitPhase("awaiting_signature");
      emitPhase("settling");
    });

    // Attempting to close via Escape shows recovery instructions instead of closing immediately
    await user.keyboard("{Escape}");
    expect(defaultProps.onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent(/settlement is already in progress/i);
    expect(screen.getByRole("alert")).toHaveTextContent(/stellar explorer/i);

    // Keep waiting dismisses the warning
    await user.click(screen.getByRole("button", { name: /keep waiting/i }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // Pressing Close again and choosing Close anyway aborts the controller and closes the modal
    await user.click(screen.getByRole("button", { name: "Close" }));
    await user.click(screen.getByRole("button", { name: /close anyway/i }));
    expect(capturedSignal?.aborted).toBe(true);
    expect(defaultProps.onClose).toHaveBeenCalledTimes(1);
  });

  it("aborts safely when Cancel purchase is clicked before settlement", async () => {
    let capturedSignal: AbortSignal | undefined;
    mockPurchaseResource.mockImplementation(
      (
        _url: string,
        _addr: string,
        opts?: { signal?: AbortSignal; onPhaseChange?: (p: PurchasePhase) => void },
      ) => {
        capturedSignal = opts?.signal;
        opts?.onPhaseChange?.("awaiting_signature");
        return new Promise<PurchaseResult>((_resolve, reject) => {
          opts?.signal?.addEventListener("abort", () => {
            reject(new PurchaseError("Purchase was cancelled.", undefined, "ABORTED"));
          });
        });
      },
    );

    const user = userEvent.setup();
    render(<BuyModal {...defaultProps} walletAddress="GWALLET123" />);

    await user.click(screen.getByRole("button", { name: /pay 1\.50 usdc/i }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /cancel purchase/i })).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: /cancel purchase/i }));
    expect(capturedSignal?.aborted).toBe(true);
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(/no funds were charged/i);
    });
  });

  it("aborts with actionable network mismatch error when Freighter is on the wrong network", async () => {
    mockCheckNetwork.mockResolvedValue(
      "Network mismatch: your wallet is on a different network. Switch Freighter to Stellar Testnet before signing.",
    );

    const user = userEvent.setup();
    render(<BuyModal {...defaultProps} walletAddress="GWALLET123" />);

    await user.click(screen.getByRole("button", { name: /pay 1\.50 usdc/i }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(/switch freighter to stellar testnet/i);
    });
    expect(mockPurchaseResource).not.toHaveBeenCalled();

    // Retry works after fixing network
    mockCheckNetwork.mockResolvedValue(null);
    mockPurchaseResource.mockResolvedValue({ url: "https://example.com/resource" });
    await user.click(screen.getByRole("button", { name: /try again/i }));

    await waitFor(() => {
      expect(screen.getByText(/payment successful/i)).toBeInTheDocument();
    });
  });

  it("aborts an in-flight purchase if the connected wallet address switches mid-flight", async () => {
    let capturedSignal: AbortSignal | undefined;
    mockPurchaseResource.mockImplementation(
      (
        _url: string,
        _addr: string,
        opts?: { signal?: AbortSignal; onPhaseChange?: (p: PurchasePhase) => void },
      ) => {
        capturedSignal = opts?.signal;
        opts?.onPhaseChange?.("awaiting_signature");
        return new Promise<PurchaseResult>(() => {});
      },
    );

    const { result, rerender } = renderHook<BuyState, { addr: string | null }>(
      ({ addr }) => useBuyResource(addr),
      { initialProps: { addr: "GWALLET_A" } },
    );

    act(() => {
      void result.current.buy("https://api.example.com/resources/abc");
    });

    await waitFor(() => {
      expect(result.current.status).toBe("awaiting_signature");
    });

    // Switch Freighter account mid-flight
    rerender({ addr: "GWALLET_B" });

    await waitFor(() => {
      expect(capturedSignal?.aborted).toBe(true);
      expect(result.current.status).toBe("failed");
      expect(result.current.errorCode).toBe("WALLET_MISMATCH");
      expect(result.current.error).toMatch(/wallet account changed/i);
    });
  });

  it("closes on Close button click and copies access URL via fallback button", async () => {
    const user = userEvent.setup();
    const onCopyUrl = vi.fn();

    const Trigger = () => {
      const [open, setOpen] = React.useState(false);
      return (
        <div>
          <button onClick={() => setOpen(true)}>Open Buy</button>
          {open && (
            <BuyModal
              {...defaultProps}
              walletAddress="GWALLET123"
              onCopyUrl={onCopyUrl}
              onClose={() => setOpen(false)}
            />
          )}
        </div>
      );
    };

    render(<Trigger />);
    await user.click(screen.getByRole("button", { name: /open buy/i }));

    await user.click(screen.getByRole("button", { name: /copy access url instead/i }));
    expect(onCopyUrl).toHaveBeenCalledWith(defaultProps.accessUrl);

    await user.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
  });

  it("enforces valid explicit state machine transitions", () => {
    expect(canTransitionBuyStatus("idle", "requesting_402")).toBe(true);
    expect(canTransitionBuyStatus("requesting_402", "awaiting_signature")).toBe(true);
    expect(canTransitionBuyStatus("awaiting_signature", "settling")).toBe(true);
    expect(canTransitionBuyStatus("settling", "settled")).toBe(true);
    expect(canTransitionBuyStatus("settling", "failed")).toBe(true);
    expect(canTransitionBuyStatus("idle", "settled")).toBe(false);
    expect(canTransitionBuyStatus("idle", "settling")).toBe(false);
  });
});
