const API_BASE = import.meta.env.VITE_API_URL ?? "";

export interface PaymentReceipt {
  id: string;
  resourceId: string;
  resourceTitle?: string;
  amount: string;
  currency?: string;
  payerAddress: string;
  recipientAddress: string;
  paidAt: string;
  txHash?: string;
  network?: string;
  /** Optional Ed25519 signature (hex or base64) over the canonical receipt payload. */
  signature?: string;
  /** Optional Stellar G... Ed25519 public key that signed the receipt. */
  signerPublicKey?: string;
  /** Optional SHA-256 hex digest of the canonical receipt payload. */
  payloadHash?: string;
}

export async function fetchReceipt(
  paymentId: string,
  signal?: AbortSignal,
): Promise<PaymentReceipt> {
  const res = await fetch(`${API_BASE}/payments/${encodeURIComponent(paymentId)}/receipt`, {
    signal,
  });
  if (!res.ok) throw new Error("Failed to load receipt");
  return res.json();
}

export async function fetchBuyerPayments(
  address: string,
  signal?: AbortSignal,
): Promise<PaymentReceipt[]> {
  const res = await fetch(`${API_BASE}/buyers/${encodeURIComponent(address)}/payments`, {
    signal,
  });
  if (!res.ok) throw new Error("Failed to load buyer payments");
  return res.json();
}
