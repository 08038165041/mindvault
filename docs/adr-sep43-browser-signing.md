# ADR: SEP-43 Browser Wallet Signing & Multi-Wallet Client Architecture

| Field       | Value                                                        |
| ----------- | ------------------------------------------------------------ |
| **Status**  | Accepted                                                     |
| **Date**    | 2026-12-18                                                   |
| **Issue**   | [#463](https://github.com/Gospelsam019/mindvault/issues/463) |
| **Authors** | MindVault Contributors                                       |

---

## Context

MindVault operations require cryptographic Stellar signatures from end users across two distinct flows:

1. **Contract state mutations (`vault-registry`):** `register`, `set_price`, `transfer_ownership`, `update_metadata`, `set_listed`, and `freeze_metadata` invoke `creator.require_auth()` on Soroban.
2. **x402 USDC payments (`ExactStellarScheme`):** Purchasing a resource (`GET /resources/:id`) requires the buyer to sign a Soroban authorization entry (`signAuthEntry`) or transaction (`signTransaction`) transferring USDC to the creator.

MindVault supports browser users (`web/`), autonomous AI agents (`mcp/`), and server automation (`server/`). Storing creator or buyer `S...` secret keys in the web frontend or transmitting them to the Express backend would violate non-custodial security and break browser wallet UX.

---

## Decision Drivers

- **Zero secret exposure in browser or API:** User `S...` secret keys must never be typed into web forms, persisted in `localStorage`, or sent to the MindVault server.
- **Standardized wallet boundary:** Use Stellar's **SEP-43** wallet interface (`signTransaction`, `signAuthEntry`, `getNetworkDetails`, `getAddress`) via `@stellar/freighter-api`.
- **Network safety:** Catch wallet network mismatches (e.g. Freighter on Mainnet while app targets Testnet) before prompting the user to sign.
- **Client-agnostic backend:** The Express API should build the same unsigned Soroban transaction XDR whether the caller signs via Freighter in a browser or via a local keypair in `@mindvault/mcp`.

---

## Decision

MindVault adopts **SEP-43 delegated signing** in the browser paired with **prepare/submit XDR endpoints** and a **client-side `ClientStellarSigner`** for x402:

### 1. Browser Registry Mutations (Server Prepare → SEP-43 Sign → Server Submit)

For on-chain resource mutations initiated from the web app:

1. **Prepare (`server/src/routes/resources.ts` + `server/src/services/registryClient.ts`):**
   - `GET /resources/:id/register/prepare`, `POST /resources/:id/price/prepare`, and `POST /resources/:id/ownership/prepare` build an unsigned Soroban transaction (`{ simulate: false }`) and return `{ unsignedXdr, networkPassphrase }`.
2. **Network preflight (`web/src/hooks/useNetworkCheck.ts`):**
   - `checkNetwork(expectedPassphrase)` dynamically imports `@stellar/freighter-api` and calls `getNetworkDetails()` to warn the user if Freighter's active network passphrase disagrees with the server's `networkPassphrase`.
3. **SEP-43 wallet signature (`web/src/hooks/useEditPrice.ts`, `web/src/hooks/useTransferOwnership.ts`):**
   - Dynamically imports `@stellar/freighter-api` and calls `freighter.signTransaction(unsignedXdr, { networkPassphrase })`, extracting `signedTxXdr` and surfacing any wallet rejection error.
4. **Submit & confirm (`POST /resources/:id/register`, `/price`, `/ownership`):**
   - Validates the signed envelope with `TransactionBuilder.fromXDR(signedXdr, NETWORK_PASSPHRASE)`, submits it to `config.SOROBAN_RPC_URL`, polls `getTransaction` until `SUCCESS` / `FAILED` / timeout, and updates Postgres only after on-chain confirmation.

### 2. Browser x402 Purchases (`createFreighterSigner` in `web/src/lib/x402Buy.ts`)

1. `createFreighterSigner(address, networkPassphrase)` builds an `@x402/stellar` `ClientStellarSigner` whose `signAuthEntry` and `signTransaction` methods dynamically import `@stellar/freighter-api` and pass `networkPassphrase` + `address` from the active `NetworkPreset` (`VITE_STELLAR_NETWORK`).
2. `purchaseResource` registers `new ExactStellarScheme(signer)` on `x402Client`, wraps `fetch` with `wrapFetchWithPayment`, and surfaces HTTP `402` / `409` / `503` errors and `x-payment-response` settlement transaction hashes (linked to Stellar Explorer).

### 3. Wallet Session & Multi-Client Symmetry

- **Browser session (`web/src/hooks/useWalletConnection.ts`):** Persists only the public `G...` address under `localStorage` key `mindvault-wallet-address` and re-validates on mount via `isConnected()` and `getPublicKey()`.
- **MCP & server clients:** Call the exact same `/register/prepare`, `/price/prepare`, `/ownership/prepare` (or `@mindvault/registry-client` directly) and sign locally with a `Keypair` (`Transaction(xdr, networkPassphrase).sign(keypair)`). MCP stores agent wallets in `~/.mindvault/state.json` profiles (`mcp/src/tools/state.ts`) and explicitly warns against plaintext `MINDVAULT_AGENT_SECRET` env vars.

### 4. Implementation Consistency Note

`web/src/components/RegisterModal.tsx` still calls the legacy global `window.freighterApi.signTransaction` interface declared in `web/src/types/freighter.d.ts` (returning `Promise<string>`), whereas `useEditPrice.ts`, `useTransferOwnership.ts`, `useNetworkCheck.ts`, and `x402Buy.ts` use the modern `@stellar/freighter-api` v6 dynamic import (returning `{ signedTxXdr, signerAddress, error }`). New browser signing features must use the `@stellar/freighter-api` v6 module API; migrating `RegisterModal.tsx` and `useWalletConnection.ts` onto `@stellar/freighter-api` v6 is tracked as incremental cleanup so non-Freighter SEP-43 adapters can plug into one interface.

---

## Consequences

### Positive

- **Non-custodial security:** Creators and buyers retain full custody of their Stellar private keys in Freighter (browser) or local profiles (`mcp`).
- **Bundle efficiency:** Dynamic `import("@stellar/freighter-api")` keeps wallet SDK code out of the initial web catalog bundle.
- **Single server contract:** The Express prepare/submit API works unchanged across browser wallets, MCP agents, and CLI tools.

### Negative / Trade-offs

- **Multi-round-trip latency:** Prepare → wallet popup → submit → Soroban RPC polling takes multiple seconds and can hit HTTP `504` confirmation timeouts during Soroban congestion (requiring `eventListener.ts` / `reconcile.ts` follow-up).
- **Freighter-coupled hooks:** While `createFreighterSigner` and `useEditPrice` / `useTransferOwnership` follow SEP-43 semantics, supporting additional browser wallets (e.g. Lobstr, xBull, Albedo via Stellar Wallets Kit) will require abstracting the dynamic `@stellar/freighter-api` import behind a shared browser wallet adapter.

---

## References

- [`web/src/lib/x402Buy.ts`](../web/src/lib/x402Buy.ts) — SEP-43 `ClientStellarSigner` and x402 purchase flow
- [`web/src/hooks/useWalletConnection.ts`](../web/src/hooks/useWalletConnection.ts) — wallet session restore/connect
- [`web/src/hooks/useNetworkCheck.ts`](../web/src/hooks/useNetworkCheck.ts) — pre-sign Freighter network verification
- [`web/src/hooks/useEditPrice.ts`](../web/src/hooks/useEditPrice.ts) — prepare → SEP-43 sign → submit price update
- [`web/src/hooks/useTransferOwnership.ts`](../web/src/hooks/useTransferOwnership.ts) — prepare → SEP-43 sign → submit ownership transfer
- [`web/src/components/RegisterModal.tsx`](../web/src/components/RegisterModal.tsx) — registration signing modal
- [`docs/creator-signed-registration-flow.md`](creator-signed-registration-flow.md) — prepare/submit registration API flow
- [`docs/sdk-integration-guide.md`](sdk-integration-guide.md#recipe-4-browser-signing-with-freighter-sep-43) — SDK Freighter signing recipe
