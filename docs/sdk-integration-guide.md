# `@mindvault/registry-client` SDK Integration Guide

Authoritative integration guide and TypeScript recipes for building custom indexers, autonomous bots, backend services, and browser frontends against the MindVault `vault-registry` Soroban smart contract using `@mindvault/registry-client`.

Every imported symbol in this guide is verified against [`packages/registry-client/src/index.ts`](../packages/registry-client/src/index.ts) and [`packages/registry-client/src/generated/index.ts`](../packages/registry-client/src/generated/index.ts).

---

## Table of Contents

- [Installation & Build](#installation--build)
- [Network Presets & Configuration Validation](#network-presets--configuration-validation)
- [USDC `i128` Base-Unit Scaling (7 Decimals)](#usdc-i128-base-unit-scaling-7-decimals)
- [Recipe 1: Read-Only Catalog Paging (`list_page`, `list_listed_page`, `list_by_creator_page`, `list_by_tag_page`)](#recipe-1-read-only-catalog-paging)
- [Recipe 2: Point Reads, Batch Reads & Discovery Info](#recipe-2-point-reads-batch-reads--discovery-info)
- [Recipe 3: Node.js Server Keypair Signing & Simulation](#recipe-3-nodejs-server-keypair-signing--simulation)
- [Recipe 4: Browser Signing with Freighter (SEP-43)](#recipe-4-browser-signing-with-freighter-sep-43)
- [Recipe 5: Decoding `Result<T>` & Contract Error Codes (`Errors`)](#recipe-5-decoding-resultt--contract-error-codes-errors)
- [Recipe 6: Soroban State Archival & TTL Extension (`extend_resource_ttl`)](#recipe-6-soroban-state-archival--ttl-extension-extend_resource_ttl)
- [Recipe 7: Detecting Binding Drift (`checkContractBindings`)](#recipe-7-detecting-binding-drift-checkcontractbindings)

---

## Installation & Build

Inside the MindVault monorepo, packages declare a workspace dependency:

```json
{
  "dependencies": {
    "@mindvault/registry-client": "workspace:*"
  }
}
```

Ensure the compiled package artifacts exist before importing from TypeScript or Node:

```bash
pnpm run build:registry-client
```

For browser apps (Vite/Webpack), `@mindvault/registry-client` bundles the `buffer` polyfill and `@stellar/stellar-sdk` re-exports (`Networks`, `Transaction`, `Keypair`, `Address`, `rpc`, `contract`).

---

## Network Presets & Configuration Validation

MindVault ships canonical presets in `networks` (`packages/registry-client/src/networks.ts`) for `testnet` and `mainnet`:

| Field                       | `networks.testnet`                                           | `networks.mainnet`                                                     |
| --------------------------- | ------------------------------------------------------------ | ---------------------------------------------------------------------- |
| `stellarNetwork`            | `"testnet"`                                                  | `"mainnet"`                                                            |
| `x402Network`               | `"stellar:testnet"`                                          | `"stellar:pubnet"`                                                     |
| `networkPassphrase`         | `Networks.TESTNET` (`"Test SDF Network ; September 2015"`)   | `Networks.PUBLIC` (`"Public Global Stellar Network ; September 2015"`) |
| `sorobanRpcUrl`             | `"https://soroban-testnet.stellar.org"`                      | `"https://soroban.stellar.org"`                                        |
| `horizonUrl`                | `"https://horizon-testnet.stellar.org"`                      | `"https://horizon.stellar.org"`                                        |
| `explorerBaseUrl`           | `"https://stellar.expert"`                                   | `"https://stellar.expert"`                                             |
| `explorerNetwork`           | `"testnet"`                                                  | `"public"`                                                             |
| `usdcSacContractId`         | `"CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA"` | `"CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75"`           |
| `usdcClassicIssuer`         | `"GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5"` | `"GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN"`           |
| `defaultRegistryContractId` | `"CDQKUIADLO5S5WEHEUTTXX2M45WAHVRU2PBEBD6ZGDKMOP5A72FJ3OD4"` | `null` (must be set explicitly via `VAULT_REGISTRY_CONTRACT_ID`)       |

### Validating Config at Startup

Always validate that `STELLAR_NETWORK`, `NETWORK` (x402), `SOROBAN_RPC_URL`, `HORIZON_URL`, `USDC_CONTRACT_ID`, and `VAULT_REGISTRY_CONTRACT_ID` belong to the same Stellar network before constructing clients:

```ts
import {
  applyNetworkEnvDefaults,
  createRegistryClient,
  getNetworkPreset,
  networkPassphraseForX402,
  parseStellarNetwork,
  resolveStellarNetwork,
  validateNetworkConfig,
  type NetworkPreset,
  type StellarDeploymentNetwork,
  type VaultRegistryClient,
} from "@mindvault/registry-client";

export function createValidatedRegistryClient(rawEnv: NodeJS.ProcessEnv = process.env): {
  client: VaultRegistryClient;
  preset: NetworkPreset;
} {
  // Fills missing NETWORK, SOROBAN_RPC_URL, and USDC_CONTRACT_ID from STELLAR_NETWORK
  const env = applyNetworkEnvDefaults(rawEnv);

  // parseStellarNetwork returns undefined if unrecognized; resolveStellarNetwork defaults to "testnet"
  const explicit = parseStellarNetwork(rawEnv.STELLAR_NETWORK);
  if (rawEnv.STELLAR_NETWORK && !explicit) {
    throw new Error(`Unsupported STELLAR_NETWORK: "${rawEnv.STELLAR_NETWORK}"`);
  }
  const stellarNetwork: StellarDeploymentNetwork = resolveStellarNetwork(env.STELLAR_NETWORK);
  const preset = getNetworkPreset(stellarNetwork);

  const contractId = env.VAULT_REGISTRY_CONTRACT_ID ?? preset.defaultRegistryContractId ?? "";
  if (!contractId) {
    throw new Error(
      `VAULT_REGISTRY_CONTRACT_ID is required for ${stellarNetwork} (preset default is null).`,
    );
  }

  const x402Network = env.NETWORK ?? preset.x402Network;
  const sorobanRpcUrl = env.SOROBAN_RPC_URL ?? preset.sorobanRpcUrl;

  const issues = validateNetworkConfig({
    stellarNetwork,
    x402Network,
    sorobanRpcUrl,
    horizonUrl: env.HORIZON_URL,
    usdcSacContractId: env.USDC_CONTRACT_ID,
    registryContractId: contractId,
  });

  if (issues.length > 0) {
    const details = issues.map((i) => `${i.field}: ${i.message}`).join("; ");
    throw new Error(`Inconsistent Stellar network configuration: ${details}`);
  }

  const client = createRegistryClient({
    contractId,
    rpcUrl: sorobanRpcUrl,
    networkPassphrase: networkPassphraseForX402(x402Network),
  });

  return { client, preset };
}
```

---

## USDC `i128` Base-Unit Scaling (7 Decimals)

Soroban's `vault-registry` contract stores every monetary value (`Resource.price`, `Lease.amount`, `PaymentReceipt.amount`) as a signed 128-bit integer (`i128` → TypeScript `bigint`) scaled to **7 decimal places** (`USDC_DECIMALS = 7`, `1 USDC = 10_000_000` base units):

| Decimal USDC     | `i128` Base Units (`bigint`) | Notes                                               |
| ---------------- | ---------------------------- | --------------------------------------------------- |
| `"0.0000001"`    | `1n`                         | Smallest representable non-zero unit                |
| `"0.10"`         | `1_000_000n`                 | Default `VERIFICATION_PRICE`                        |
| `"1.50"`         | `15_000_000n`                | `1.5 * 10^7`                                        |
| `"100000000000"` | `1_000_000_000_000_000_000n` | `MAX_PRICE` (`10^18` base units = 100 billion USDC) |

> [!WARNING]
> **Never use JavaScript `number` / `parseFloat` for exact USDC math.** Floating-point arithmetic introduces rounding errors (e.g. `0.29 * 10_000_000 === 2899999.9999999995`), and Soroban's `record_payment` and `buy_lease` enforce **exact** `i128` equality. Also note: Stellar XLM stroops use `10^-7` XLM, and Stellar USDC uses `10^-7` USDC (`USDC_BASE_UNITS_PER_USDC = 10_000_000`); never confuse them with Ethereum's 6-decimal USDC (`10^6`).

Use pure `BigInt` string parsing and formatting:

```ts
const USDC_DECIMALS = 7;
const USDC_SCALE = 10_000_000n;

/** Convert a non-negative USDC decimal string (max 7 decimals) to i128 base units. */
export function usdcToBaseUnits(amount: string): bigint {
  const trimmed = amount.trim();
  if (!/^\d+(?:\.\d{1,7})?$/.test(trimmed)) {
    throw new Error(
      `Invalid USDC amount "${amount}": expected decimal with <= 7 fractional digits`,
    );
  }
  const [whole, frac = ""] = trimmed.split(".");
  return BigInt(whole) * USDC_SCALE + BigInt(frac.padEnd(USDC_DECIMALS, "0"));
}

/** Format an i128 base-unit bigint into a decimal USDC string. */
export function baseUnitsToUsdc(units: bigint, { trimTrailingZeros = true } = {}): string {
  const negative = units < 0n;
  const abs = negative ? -units : units;
  const whole = abs / USDC_SCALE;
  const fracRaw = (abs % USDC_SCALE).toString().padStart(USDC_DECIMALS, "0");
  const frac = trimTrailingZeros ? fracRaw.replace(/0+$/, "") : fracRaw;
  const body = frac.length > 0 ? `${whole}.${frac}` : `${whole}`;
  return negative ? `-${body}` : body;
}
```

---

## Recipe 1: Read-Only Catalog Paging

The contract caps every page method at `LIST_PAGE_CAP = 20` items per call. Read-only calls only simulate against Soroban RPC — **no secret key or signing is required**.

### Global Catalog & Listed-Only Paging (`CatalogPage`)

`list_page` and `list_listed_page` return a `CatalogPage` with `{ items: Resource[], next_cursor: Option<number> }`. Stop when `next_cursor === undefined` (`Option<u32>` maps to `number | undefined` in the generated bindings):

```ts
import {
  createRegistryClient,
  networks,
  type CatalogPage,
  type Resource,
} from "@mindvault/registry-client";

export async function fetchAllListedResources(): Promise<Resource[]> {
  const preset = networks.testnet;
  const client = createRegistryClient({
    contractId: preset.defaultRegistryContractId!,
    rpcUrl: preset.sorobanRpcUrl,
    networkPassphrase: preset.networkPassphrase,
  });

  const collected: Resource[] = [];
  let cursor = 0;

  while (true) {
    // Only returns resources whose state === { tag: "Listed" }
    const tx = await client.list_listed_page({ cursor, limit: 20 });
    const page: CatalogPage = tx.result;
    collected.push(...page.items);

    if (page.next_cursor === undefined) {
      break;
    }
    cursor = page.next_cursor;
  }

  return collected;
}
```

### Creator & Tag Index Paging (`IdCursor` / `IdPage`)

Because a creator's index or tag index can lose items between pages (via tombstones or ownership transfers), `list_by_creator_page` and `list_by_tag_page` use a resilient `IdCursor` (`Start` → `After(position, last_id, created_at)` → `End`):

```ts
import {
  createRegistryClient,
  networks,
  type IdCursor,
  type IdPage,
  type Resource,
} from "@mindvault/registry-client";

export async function fetchResourcesByTag(tag: string): Promise<Resource[]> {
  const preset = networks.testnet;
  const client = createRegistryClient({
    contractId: preset.defaultRegistryContractId!,
    rpcUrl: preset.sorobanRpcUrl,
    networkPassphrase: preset.networkPassphrase,
  });

  const items: Resource[] = [];
  let cursor: IdCursor = { tag: "Start", values: undefined };

  while (cursor.tag !== "End") {
    const tx = await client.list_by_tag_page({ tag, cursor, limit: 20 });
    const page: IdPage = tx.result;
    items.push(...page.items);
    cursor = page.next_cursor;
  }

  return items;
}
```

---

## Recipe 2: Point Reads, Batch Reads & Discovery Info

Batch reads (`get_many`, `exists_many`, `get_owner_many`) are capped at `MAX_BATCH_READ = 20` IDs per call and save RPC round-trips for indexers and servers.

```ts
import {
  createRegistryClient,
  networks,
  type RegistryInfo,
  type Resource,
} from "@mindvault/registry-client";

export async function inspectRegistryAndBatch(ids: string[]): Promise<{
  info: RegistryInfo;
  totalCount: number;
  listedCount: number;
  found: Resource[];
}> {
  const preset = networks.testnet;
  const client = createRegistryClient({
    contractId: preset.defaultRegistryContractId!,
    rpcUrl: preset.sorobanRpcUrl,
    networkPassphrase: preset.networkPassphrase,
  });

  const [infoTx, countTx, listedTx] = await Promise.all([
    client.registry_info(),
    client.count(),
    client.listed_count(),
  ]);

  const found: Resource[] = [];
  // Chunk IDs to <= 20 per invocation (MAX_BATCH_READ)
  for (let i = 0; i < ids.length; i += 20) {
    const chunk = ids.slice(i, i + 20);
    const batchTx = await client.get_many({ ids: chunk });
    if (batchTx.result.isOk()) {
      for (const maybeResource of batchTx.result.unwrap()) {
        if (maybeResource !== undefined) {
          found.push(maybeResource);
        }
      }
    }
  }

  return {
    info: infoTx.result,
    totalCount: countTx.result,
    listedCount: listedTx.result,
    found,
  };
}
```

---

## Recipe 3: Node.js Server Keypair Signing & Simulation

Contract methods return an `AssembledTransaction<T>` from `@stellar/stellar-sdk/contract`.

- By default (`simulate: true`), calling `client.register(...)` builds and **simulates** the transaction against Soroban RPC (populating resource footprint, auth entries, and fees) without submitting it.
- To execute the write on-chain from Node.js, inspect `tx.result` first if desired, then call `tx.signAndSend({ signTransaction })` using a `Keypair`.

```ts
import { Keypair, Transaction, createRegistryClient, networks } from "@mindvault/registry-client";

export async function registerResourceFromNode(params: {
  secretKey: string;
  contractId: string;
  resourceId: string;
  priceUsdc: string;
  metadataUri: string;
  tags: string[];
}): Promise<string> {
  const preset = networks.testnet;
  const keypair = Keypair.fromSecret(params.secretKey);

  const client = createRegistryClient({
    contractId: params.contractId,
    rpcUrl: preset.sorobanRpcUrl,
    networkPassphrase: preset.networkPassphrase,
    publicKey: keypair.publicKey(),
  });

  // 1. Build & simulate the Soroban invocation
  const [whole, frac = ""] = params.priceUsdc.split(".");
  const priceStroops = BigInt(whole) * 10_000_000n + BigInt(frac.padEnd(7, "0"));

  const assembled = await client.register({
    creator: keypair.publicKey(),
    id: params.resourceId,
    price: priceStroops,
    metadata: params.metadataUri,
    tags: params.tags,
  });

  // 2. Abort early if simulation returned a contract error (saves fees)
  if (assembled.result.isErr()) {
    throw new Error(`Simulation failed: ${assembled.result.unwrapErr().message}`);
  }

  // 3. Sign and submit to Soroban RPC
  const sent = await assembled.signAndSend({
    signTransaction: async (xdr: string) => {
      const stellarTx = new Transaction(xdr, preset.networkPassphrase);
      stellarTx.sign(keypair);
      return { signedTxXdr: stellarTx.toXDR() };
    },
  });

  const txHash = sent.sendTransactionResponse?.hash;
  if (!txHash) {
    throw new Error("Soroban RPC did not return a transaction hash");
  }
  return txHash;
}
```

> [!TIP]
> For delegated creator-signed flows (where the MindVault server prepares an unsigned XDR and returns it to a browser or remote agent), pass `{ simulate: false }` (or simulate on the server before returning `tx.toXDR()`) and submit the signed XDR with `rpc.Server.sendTransaction`. See `server/src/services/registryClient.ts` for the server's `buildRegisterTx` / `submitSignedTx` implementation.

---

## Recipe 4: Browser Signing with Freighter (SEP-43)

In browser apps, never handle raw `S...` secret keys. Use `@stellar/freighter-api` to retrieve the user's address, verify the Freighter network matches the target `networkPassphrase`, and sign the `AssembledTransaction`:

```ts
import {
  createRegistryClient,
  networks,
  type StellarDeploymentNetwork,
} from "@mindvault/registry-client";

export async function setPriceInBrowser(params: {
  network: StellarDeploymentNetwork;
  contractId: string;
  resourceId: string;
  newPriceStroops: bigint;
}): Promise<string> {
  const preset = networks[params.network];
  const freighter = await import("@stellar/freighter-api");

  // 1. Check connection and active wallet network
  const conn = await freighter.isConnected();
  if (!conn.isConnected) {
    throw new Error("Freighter extension is not connected.");
  }

  const netDetails = await freighter.getNetworkDetails();
  if (netDetails.error || netDetails.networkPassphrase !== preset.networkPassphrase) {
    throw new Error(
      `Switch Freighter to ${params.network === "mainnet" ? "Stellar Mainnet" : "Stellar Testnet"} before signing.`,
    );
  }

  const addrRes = await freighter.getAddress();
  if (addrRes.error || !addrRes.address) {
    throw new Error(addrRes.error?.message ?? "Unable to read public key from Freighter.");
  }

  // 2. Construct and simulate the set_price invocation
  const client = createRegistryClient({
    contractId: params.contractId,
    rpcUrl: preset.sorobanRpcUrl,
    networkPassphrase: preset.networkPassphrase,
    publicKey: addrRes.address,
  });

  const assembled = await client.set_price({
    id: params.resourceId,
    new_price: params.newPriceStroops,
  });

  if (assembled.result.isErr()) {
    throw new Error(`Contract rejected set_price: ${assembled.result.unwrapErr().message}`);
  }

  // 3. Request SEP-43 transaction signature via Freighter popup
  const sent = await assembled.signAndSend({
    signTransaction: async (xdr: string) => {
      const signed = await freighter.signTransaction(xdr, {
        networkPassphrase: preset.networkPassphrase,
        address: addrRes.address,
      });
      if (signed.error || !signed.signedTxXdr) {
        throw new Error(signed.error?.message ?? "Wallet rejected transaction signing.");
      }
      return { signedTxXdr: signed.signedTxXdr, signerAddress: signed.signerAddress };
    },
  });

  return sent.sendTransactionResponse?.hash ?? "";
}
```

---

## Recipe 5: Decoding `Result<T>` & Contract Error Codes (`Errors`)

Fallible contract methods wrap their return value in `@stellar/stellar-sdk/contract`'s `Result<T>` (`tx.result.isOk()` / `tx.result.isErr()`), while the `Errors` export maps every numeric Soroban `Error` code (`1`–`50`) to its variant name.

When an un-simulated or failed RPC submission throws an error string containing `Error(Contract, #<code>)`, you can decode it back to the exact contract variant:

```ts
import { Errors, createRegistryClient, networks, type Resource } from "@mindvault/registry-client";

export type ContractErrorCode = keyof typeof Errors;

/** Decode a numeric contract error code or RPC error message into a readable variant. */
export function decodeContractError(err: unknown): {
  code: number | null;
  variant: string;
  message: string;
} {
  const raw = err instanceof Error ? err.message : String(err);
  const match = /Error\(Contract,\s*#(\d+)\)/.exec(raw);
  if (match) {
    const code = Number(match[1]) as ContractErrorCode;
    const entry = Errors[code];
    if (entry) {
      return {
        code,
        variant: entry.message,
        message: `vault-registry error #${code} (${entry.message})`,
      };
    }
  }
  return { code: null, variant: "Unknown", message: raw };
}

/** Example: Result<Resource> handling with explicit NotFound check. */
export async function getResourceOrNull(id: string): Promise<Resource | null> {
  const preset = networks.testnet;
  const client = createRegistryClient({
    contractId: preset.defaultRegistryContractId!,
    rpcUrl: preset.sorobanRpcUrl,
    networkPassphrase: preset.networkPassphrase,
  });

  const tx = await client.get({ id });
  if (tx.result.isErr()) {
    const contractErr = tx.result.unwrapErr();
    if (contractErr.message === Errors[2].message) {
      return null; // NotFound (#2)
    }
    throw new Error(`Registry read failed: ${contractErr.message}`);
  }
  return tx.result.unwrap();
}
```

### Common Error Codes to Handle Explicitly

| Code | `Errors[code].message`   | Cause & Remediation                                                            |
| ---- | ------------------------ | ------------------------------------------------------------------------------ |
| `1`  | `AlreadyRegistered`      | Resource ID already exists; generate a fresh ID or skip                        |
| `2`  | `NotFound`               | Resource, payment receipt, lease, or anchor does not exist                     |
| `3`  | `InvalidPrice`           | Price is `<= 0` or too small for configured `royalty_bps`                      |
| `6`  | `Unauthorized`           | Signer does not match `creator`, `admin`, or `moderator`                       |
| `11` | `InvalidResourceId`      | ID must be 1–24 lowercase ASCII alphanumeric characters                        |
| `17` | `PriceExceedsMax`        | Exceeds `MAX_PRICE` (`10^18` base units)                                       |
| `22` | `MetadataFrozen`         | `freeze_metadata` or immutable `sha256:`/`sha-256:` pointer blocks updates     |
| `40` | `ContractPaused`         | Global pause (`set_paused`) or payment pause (`set_payments_paused`) is active |
| `47` | `PaymentAmountMismatch`  | Payment amount differs from `Resource.price`                                   |
| `50` | `AdminNominationExpired` | `accept_admin` called before `ADMIN_NOMINATION_MIN_GAP` or after expiry        |

---

## Recipe 6: Soroban State Archival & TTL Extension (`extend_resource_ttl`)

Soroban persistent ledger entries expire if their Time-To-Live (TTL) is not periodically extended:

- **Automatic bumps on contract calls:** `vault-registry` uses `DAY_IN_LEDGERS = 17,280` (~5s per ledger), `BUMP_AMOUNT = 30 * DAY_IN_LEDGERS` (~30 days), and `LIFETIME_THRESHOLD = 29 * DAY_IN_LEDGERS`. Every write — and read paths like `get`, `exists_many`, `list_by_tag`, `get_lease`, `pending_admin_expiry`, and `creator_earnings_estimate` — bumps the touched entries when their remaining TTL drops below `LIFETIME_THRESHOLD`.
- **Explicit TTL extension:** Creators with infrequently accessed resources can proactively extend both `DataKey::Resource(id)` and `DataKey::MetadataPointers(id)` (emits `"ttlext"`) using `extend_resource_ttl({ creator, resource_id })`:

```ts
import { Keypair, Transaction, createRegistryClient, networks } from "@mindvault/registry-client";

export async function extendResourceTtl(params: {
  creatorSecretKey: string;
  contractId: string;
  resourceId: string;
}): Promise<void> {
  const preset = networks.testnet;
  const keypair = Keypair.fromSecret(params.creatorSecretKey);

  const client = createRegistryClient({
    contractId: params.contractId,
    rpcUrl: preset.sorobanRpcUrl,
    networkPassphrase: preset.networkPassphrase,
    publicKey: keypair.publicKey(),
  });

  const tx = await client.extend_resource_ttl({
    creator: keypair.publicKey(),
    resource_id: params.resourceId,
  });

  if (tx.result.isErr()) {
    throw new Error(`extend_resource_ttl failed: ${tx.result.unwrapErr().message}`);
  }

  await tx.signAndSend({
    signTransaction: async (xdr: string) => {
      const stellarTx = new Transaction(xdr, preset.networkPassphrase);
      stellarTx.sign(keypair);
      return { signedTxXdr: stellarTx.toXDR() };
    },
  });
}
```

**Best practices for long-lived deployments:**

1. Schedule a periodic keeper job (at least once every 14–21 days) to call `extend_resource_ttl` on creator-owned catalog items that receive low traffic, or read them via `get_many` (up to 20 IDs per call).
2. Monitor instance storage (admin, role grants, `FeeConfig`, `Paused`) — every read/write on governance state bumps instance TTL, and calling `registry_info()` or `admin()` periodically keeps instance storage live.
3. If an entry is ever archived on Soroban, it must be restored via Soroban RPC `restoreTransaction` before subsequent contract calls referencing that key will succeed.

---

## Recipe 7: Detecting Binding Drift (`checkContractBindings`)

Before running automated bots or indexers after a contract upgrade, verify that your installed `@mindvault/registry-client` spec matches the deployed contract:

```ts
import { checkContractBindings, getBindingMethodNames, networks } from "@mindvault/registry-client";

export async function assertCompatibleBindings(contractId: string): Promise<void> {
  const preset = networks.testnet;
  const localMethods = getBindingMethodNames();
  console.log(`Local bindings expose ${localMethods.length} methods.`);

  const check = await checkContractBindings({
    contractId,
    rpcUrl: preset.sorobanRpcUrl,
    networkPassphrase: preset.networkPassphrase,
    network: preset.stellarNetwork,
  });

  if (check.status === "error") {
    throw new Error(check.message);
  }
  if (check.status === "mismatch") {
    throw new Error(
      `${check.message}\nMissing from contract: ${check.comparison?.missingFromContract.join(", ")}\nMissing from bindings: ${check.comparison?.missingFromBindings.join(", ")}`,
    );
  }
}
```

---

## Further Reading

- [`packages/registry-client/README.md`](../packages/registry-client/README.md) — Package overview & quick start
- [`registry-client-bindings.md`](registry-client-bindings.md) — Regenerating bindings from testnet or local WASM
- [`contract/README.md`](../contract/README.md) — Full `vault-registry` Rust contract method & error specification
- [`architecture.md`](architecture.md) — System architecture & Architecture Decision Records (ADRs)
