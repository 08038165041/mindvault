import { describe, expect, it } from "vitest";
import { Address, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import {
  AnchorFailureReason,
  FlagReason,
  LeaseTier,
  createRegistryClient,
  networks,
  type AnchorAttempts,
  type AnchorFailure,
  type BatchPriceUpdate,
  type BatchRegisterItem,
  type BatchRegisterResult,
  type CatalogPage,
  type ContractVersion,
  type DisputeFlag,
  type EmergencyDelistEvent,
  type FeeConfig,
  type FeeConfigUpdated,
  type FeeDestination,
  type FeeDestinationConfig,
  type FeeDestinationUpdated,
  type FlagDetails,
  type FlagEvent,
  type IdCursor,
  type IdPage,
  type Lease,
  type LeaseState,
  type MetadataUpdateEvent,
  type OptFeeConfig,
  type PaymentReceipt,
  type PaymentState,
  type PriceUpdated,
  type PurchaseReceiptAnchor,
  type RegisterEvent,
  type RegistryInfo,
  type Resource,
  type ResourceState,
  type TagPopularity,
  type VerificationStatus,
  type VerifierRotation,
} from "./index.js";

/**
 * Offline live-schema contract-binding serialization tests (#452).
 *
 * Uses the embedded XDR ContractSpec inside the generated `Client` plus
 * `@stellar/stellar-sdk` XDR encoders (`nativeToScVal` / `scValToNative`)
 * to verify lossless round-trip serialization of every complex contract
 * struct, enum/union, boundary BigInt, 32-byte digest, Option, Vec, and Map
 * without making live Soroban RPC calls.
 */

const SAMPLE_CREATOR = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const SAMPLE_BUYER = "GDQP2KPQGKIHYJGXNUIYOMHARUARCA7DJT5FO2FFOOKY3B2WSQHG4W37";
const SAMPLE_CHARITY = "GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGSNFHEYVXM3XOJMDS674JZ";
const SAMPLE_HASH_HEX_64 = "a".repeat(64);
const SAMPLE_TX_HASH_128 = "f".repeat(128);

const U64_MAX = (1n << 64n) - 1n; // 18_446_744_073_709_551_615n
const I128_MIN = -(1n << 127n);
const I128_MAX = (1n << 127n) - 1n;
const MAX_CONTRACT_PRICE = 1_000_000_000_000_000_000n;
const BEYOND_MAX_SAFE_INT = BigInt(Number.MAX_SAFE_INTEGER) + 2n; // 9_007_199_254_740_993n

const client = createRegistryClient({
  contractId: networks.testnet.defaultRegistryContractId!,
  rpcUrl: networks.testnet.sorobanRpcUrl,
});

const spec = client.spec;

function udtType(name: string): xdr.ScSpecTypeDef {
  return xdr.ScSpecTypeDef.scSpecTypeUdt(new xdr.ScSpecTypeUdt({ name }));
}

function optionType(valueType: xdr.ScSpecTypeDef): xdr.ScSpecTypeDef {
  return xdr.ScSpecTypeDef.scSpecTypeOption(new xdr.ScSpecTypeOption({ valueType }));
}

function vecType(elementType: xdr.ScSpecTypeDef): xdr.ScSpecTypeDef {
  return xdr.ScSpecTypeDef.scSpecTypeVec(new xdr.ScSpecTypeVec({ elementType }));
}

function mapType(keyType: xdr.ScSpecTypeDef, valueType: xdr.ScSpecTypeDef): xdr.ScSpecTypeDef {
  return xdr.ScSpecTypeDef.scSpecTypeMap(new xdr.ScSpecTypeMap({ keyType, valueType }));
}

function bytesNType(n: number): xdr.ScSpecTypeDef {
  return xdr.ScSpecTypeDef.scSpecTypeBytesN(new xdr.ScSpecTypeBytesN({ n }));
}

function roundTripSpec<T>(
  typeDef: xdr.ScSpecTypeDef,
  value: unknown,
): { scv: xdr.ScVal; decoded: T } {
  const scv = spec.nativeToScVal(value, typeDef);
  const wireBase64 = scv.toXDR("base64");
  const parsed = xdr.ScVal.fromXDR(wireBase64, "base64");
  const decoded = spec.scValToNative<T>(parsed, typeDef);
  return { scv: parsed, decoded };
}

function roundTripGeneric<T>(
  val: unknown,
  opts?: Parameters<typeof nativeToScVal>[1],
): {
  scv: xdr.ScVal;
  decoded: T;
} {
  const scv = nativeToScVal(val, opts);
  const parsed = xdr.ScVal.fromXDR(scv.toXDR("base64"), "base64");
  const decoded = scValToNative(parsed) as T;
  return { scv: parsed, decoded };
}

function bigIntSafeJsonStringify(value: unknown): string {
  return JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? item.toString() : item));
}

describe("primitive and boundary Soroban XDR serialization", () => {
  it("round-trips u64 boundary values without precision loss", () => {
    const u64Spec = xdr.ScSpecTypeDef.scSpecTypeU64();
    for (const value of [0n, 1n, BEYOND_MAX_SAFE_INT, U64_MAX]) {
      const specResult = roundTripSpec<bigint>(u64Spec, value);
      expect(specResult.scv.switch()).toBe(xdr.ScValType.scvU64());
      expect(specResult.decoded).toBe(value);

      const genericResult = roundTripGeneric<bigint>(value, { type: "u64" });
      expect(genericResult.scv.switch()).toBe(xdr.ScValType.scvU64());
      expect(genericResult.decoded).toBe(value);
    }
  });

  it("rejects out-of-range u64 values", () => {
    const u64Spec = xdr.ScSpecTypeDef.scSpecTypeU64();
    expect(() => spec.nativeToScVal(-1n, u64Spec)).toThrow();
    expect(() => spec.nativeToScVal(U64_MAX + 1n, u64Spec)).toThrow();
  });

  it("round-trips i128 boundary values without precision loss", () => {
    const i128Spec = xdr.ScSpecTypeDef.scSpecTypeI128();
    const values = [
      I128_MIN,
      -1n,
      0n,
      1n,
      5_000_000n,
      BEYOND_MAX_SAFE_INT,
      MAX_CONTRACT_PRICE,
      I128_MAX,
    ];

    for (const value of values) {
      const specResult = roundTripSpec<bigint>(i128Spec, value);
      expect(specResult.scv.switch()).toBe(xdr.ScValType.scvI128());
      expect(specResult.decoded).toBe(value);

      const genericResult = roundTripGeneric<bigint>(value, { type: "i128" });
      expect(genericResult.scv.switch()).toBe(xdr.ScValType.scvI128());
      expect(genericResult.decoded).toBe(value);
    }
  });

  it("rejects out-of-range i128 values", () => {
    const i128Spec = xdr.ScSpecTypeDef.scSpecTypeI128();
    expect(() => spec.nativeToScVal(I128_MIN - 1n, i128Spec)).toThrow();
    expect(() => spec.nativeToScVal(I128_MAX + 1n, i128Spec)).toThrow();
  });

  it("round-trips u32 boundary values and rejects overflow", () => {
    const u32Spec = xdr.ScSpecTypeDef.scSpecTypeU32();
    for (const value of [0, 1, 4_294_967_295]) {
      const { scv, decoded } = roundTripSpec<number>(u32Spec, value);
      expect(scv.switch()).toBe(xdr.ScValType.scvU32());
      expect(decoded).toBe(value);
    }
    expect(() => spec.nativeToScVal(-1, u32Spec)).toThrow(RangeError);
    expect(() => spec.nativeToScVal(4_294_967_296, u32Spec)).toThrow(RangeError);
  });

  it("encodes 32-byte Buffer and Uint8Array values as BytesN<32> and rejects wrong lengths", () => {
    const bytes32Spec = bytesNType(32);
    const zeroHash = Buffer.alloc(32, 0x00);
    const maxHash = Buffer.alloc(32, 0xff);
    const patternUint8 = Uint8Array.from({ length: 32 }, (_, idx) => (idx * 11 + 7) & 0xff);

    for (const input of [zeroHash, maxHash, patternUint8]) {
      const specRes = roundTripSpec<Buffer>(bytes32Spec, input);
      expect(specRes.scv.switch()).toBe(xdr.ScValType.scvBytes());
      expect(Buffer.from(specRes.decoded)).toEqual(Buffer.from(input));
      expect(specRes.decoded.length).toBe(32);

      const genericRes = roundTripGeneric<Uint8Array>(input, { type: "bytes" });
      expect(genericRes.scv.switch()).toBe(xdr.ScValType.scvBytes());
      expect(Buffer.from(genericRes.decoded)).toEqual(Buffer.from(input));
    }

    expect(() => spec.nativeToScVal(Buffer.alloc(31, 0xaa), bytes32Spec)).toThrow(TypeError);
    expect(() => spec.nativeToScVal(new Uint8Array(33), bytes32Spec)).toThrow(TypeError);
  });

  it("handles empty and populated Option<T> fields consistently", () => {
    const optStr = optionType(xdr.ScSpecTypeDef.scSpecTypeString());
    const optU64 = optionType(xdr.ScSpecTypeDef.scSpecTypeU64());
    const optBytes32 = optionType(bytesNType(32));

    for (const empty of [undefined, null]) {
      const strEmpty = roundTripSpec<string | null>(optStr, empty);
      expect(strEmpty.scv.switch()).toBe(xdr.ScValType.scvVoid());
      expect(strEmpty.decoded).toBeNull();

      const u64Empty = roundTripSpec<bigint | null>(optU64, empty);
      expect(u64Empty.scv.switch()).toBe(xdr.ScValType.scvVoid());
      expect(u64Empty.decoded).toBeNull();
    }

    expect(roundTripSpec<string | null>(optStr, SAMPLE_HASH_HEX_64).decoded).toBe(
      SAMPLE_HASH_HEX_64,
    );
    expect(roundTripSpec<bigint | null>(optU64, U64_MAX).decoded).toBe(U64_MAX);

    const digest = Buffer.alloc(32, 0x42);
    const decodedDigest = roundTripSpec<Buffer | null>(optBytes32, digest).decoded;
    expect(decodedDigest).not.toBeNull();
    expect(Buffer.from(decodedDigest!)).toEqual(digest);
  });

  it("round-trips Vec and Map structures matching Soroban host XDR layout", () => {
    const vecStr = vecType(xdr.ScSpecTypeDef.scSpecTypeString());
    expect(roundTripSpec<string[]>(vecStr, []).decoded).toEqual([]);
    expect(roundTripSpec<string[]>(vecStr, ["ai", "dataset", "soroban"]).decoded).toEqual([
      "ai",
      "dataset",
      "soroban",
    ]);

    const mapSpec = mapType(
      xdr.ScSpecTypeDef.scSpecTypeString(),
      xdr.ScSpecTypeDef.scSpecTypeI128(),
    );
    const entries = new Map<string, bigint>([
      ["res-1", 5_000_000n],
      ["res-2", BEYOND_MAX_SAFE_INT],
      ["res-max", MAX_CONTRACT_PRICE],
    ]);
    const specMapResult = roundTripSpec<Array<[string, bigint]>>(mapSpec, entries);
    expect(specMapResult.scv.switch()).toBe(xdr.ScValType.scvMap());
    expect(specMapResult.decoded).toEqual([
      ["res-1", 5_000_000n],
      ["res-2", BEYOND_MAX_SAFE_INT],
      ["res-max", MAX_CONTRACT_PRICE],
    ]);

    // Generic nativeToScVal sorts map keys lexicographically for Soroban host expectations.
    const genericMap = roundTripGeneric<Record<string, bigint>>(
      { z_key: 20n, a_key: 10n },
      { type: { a_key: ["symbol", "i128"], z_key: ["symbol", "i128"] } },
    );
    const mapKeys = (genericMap.scv.map() ?? []).map((entry) => scValToNative(entry.key()));
    expect(mapKeys).toEqual(["a_key", "z_key"]);
    expect(genericMap.decoded).toEqual({ a_key: 10n, z_key: 20n });
  });
});

describe("complex contract struct XDR round-trips", () => {
  it("serializes and deserializes Resource with empty and populated Option fields", () => {
    const minimalResource: Resource = {
      content_hash: undefined,
      created_at: 100,
      creator: SAMPLE_CREATOR,
      dispute_flag: { tag: "NoFlag", values: undefined },
      frozen: false,
      id: "res-minimal",
      listed: true,
      metadata: "ipfs://QmMinimalMetadata",
      metadata_frozen_at: undefined,
      price: 5_000_000n,
      royalty_recipient: undefined,
      schema_version: 1,
      state: { tag: "Listed", values: undefined },
      tags: [],
      updated_at: 100,
      verified: { tag: "Pending", values: undefined },
      version: 1,
    };

    const decodedMinimal = roundTripSpec<Record<string, unknown>>(
      udtType("Resource"),
      minimalResource,
    ).decoded;
    expect(decodedMinimal).toEqual({
      content_hash: null,
      created_at: 100,
      creator: SAMPLE_CREATOR,
      dispute_flag: { tag: "NoFlag" },
      frozen: false,
      id: "res-minimal",
      listed: true,
      metadata: "ipfs://QmMinimalMetadata",
      metadata_frozen_at: null,
      price: 5_000_000n,
      royalty_recipient: null,
      schema_version: 1,
      state: { tag: "Listed" },
      tags: [],
      updated_at: 100,
      verified: { tag: "Pending" },
      version: 1,
    });

    const fullResource: Resource = {
      content_hash: SAMPLE_HASH_HEX_64,
      created_at: 100,
      creator: SAMPLE_CREATOR,
      dispute_flag: { tag: "Flagged", values: [FlagReason.Copyright] },
      frozen: true,
      id: "res-full",
      listed: false,
      metadata: "ipfs://QmFrozenContent",
      metadata_frozen_at: 250,
      price: BEYOND_MAX_SAFE_INT,
      royalty_recipient: SAMPLE_CHARITY,
      schema_version: 2,
      state: { tag: "Disputed", values: undefined },
      tags: ["dataset", "genomics"],
      updated_at: 300,
      verified: { tag: "Verified", values: undefined },
      version: 4,
    };

    const decodedFull = roundTripSpec<Record<string, unknown>>(
      udtType("Resource"),
      fullResource,
    ).decoded;
    expect(decodedFull).toEqual({
      content_hash: SAMPLE_HASH_HEX_64,
      created_at: 100,
      creator: SAMPLE_CREATOR,
      dispute_flag: { tag: "Flagged", values: [FlagReason.Copyright] },
      frozen: true,
      id: "res-full",
      listed: false,
      metadata: "ipfs://QmFrozenContent",
      metadata_frozen_at: 250,
      price: BEYOND_MAX_SAFE_INT,
      royalty_recipient: SAMPLE_CHARITY,
      schema_version: 2,
      state: { tag: "Disputed" },
      tags: ["dataset", "genomics"],
      updated_at: 300,
      verified: { tag: "Verified" },
      version: 4,
    });
  });

  it("serializes and deserializes FeeConfig, OptFeeConfig, and FeeDestinationConfig", () => {
    const emptyRecipientConfig: FeeConfig = {
      fee_recipient: undefined,
      platform_fee_bps: 250,
      royalty_bps: 500,
    };
    expect(
      roundTripSpec<Record<string, unknown>>(udtType("FeeConfig"), emptyRecipientConfig).decoded,
    ).toEqual({
      fee_recipient: null,
      platform_fee_bps: 250,
      royalty_bps: 500,
    });

    const populatedConfig: FeeConfig = {
      fee_recipient: SAMPLE_CREATOR,
      platform_fee_bps: 500,
      royalty_bps: 1000,
    };
    expect(roundTripSpec<FeeConfig>(udtType("FeeConfig"), populatedConfig).decoded).toEqual(
      populatedConfig,
    );

    const optNone: OptFeeConfig = { tag: "None", values: undefined };
    const optSome: OptFeeConfig = { tag: "Some", values: [populatedConfig] };
    expect(roundTripSpec<OptFeeConfig>(udtType("OptFeeConfig"), optNone).decoded).toEqual({
      tag: "None",
    });
    expect(roundTripSpec<OptFeeConfig>(udtType("OptFeeConfig"), optSome).decoded).toEqual({
      tag: "Some",
      values: [populatedConfig],
    });

    const destinations: FeeDestinationConfig[] = [
      { bps: 0, destination: { tag: "None", values: undefined } },
      { bps: 100, destination: { tag: "Burn", values: undefined } },
      { bps: 200, destination: { tag: "Charity", values: [SAMPLE_CHARITY] } },
    ];
    for (const dest of destinations) {
      const expectedTag = dest.destination.tag;
      const decoded = roundTripSpec<FeeDestinationConfig>(
        udtType("FeeDestinationConfig"),
        dest,
      ).decoded;
      expect(decoded.bps).toBe(dest.bps);
      expect(decoded.destination.tag).toBe(expectedTag);
    }
  });

  it("serializes and deserializes Lease across all LeaseState and LeaseTier variants", () => {
    const tiers = [LeaseTier.Hour, LeaseTier.Day, LeaseTier.Week];
    const states: LeaseState[] = [
      { tag: "Pending", values: undefined },
      { tag: "Active", values: undefined },
      { tag: "Revoked", values: undefined },
    ];

    for (const tier of tiers) {
      for (const state of states) {
        const lease: Lease = {
          amount: 25_000_000n * BigInt(tier + 1),
          expiry_ledger: 50_000,
          holder: SAMPLE_BUYER,
          recorded_at: 49_280,
          resource_id: "res-lease-1",
          start_ledger: 49_280,
          state,
          tier,
          tx_hash: SAMPLE_TX_HASH_128,
        };
        const decoded = roundTripSpec<Lease>(udtType("Lease"), lease).decoded;
        expect(decoded).toEqual({
          amount: lease.amount,
          expiry_ledger: 50_000,
          holder: SAMPLE_BUYER,
          recorded_at: 49_280,
          resource_id: "res-lease-1",
          start_ledger: 49_280,
          state: { tag: state.tag },
          tier,
          tx_hash: SAMPLE_TX_HASH_128,
        });
      }
    }
  });

  it("serializes and deserializes PurchaseReceiptAnchor and PaymentReceipt", () => {
    const purchaseReceipt: PurchaseReceiptAnchor = {
      buyer: SAMPLE_BUYER,
      ledger: 98_765,
      receipt_hash: SAMPLE_HASH_HEX_64,
      resource_id: "res-receipt-1",
    };
    expect(
      roundTripSpec<PurchaseReceiptAnchor>(udtType("PurchaseReceiptAnchor"), purchaseReceipt)
        .decoded,
    ).toEqual(purchaseReceipt);

    const paymentStates: PaymentState[] = [
      { tag: "Escrowed", values: undefined },
      { tag: "Settled", values: undefined },
    ];
    for (const state of paymentStates) {
      const paymentReceipt: PaymentReceipt = {
        amount: MAX_CONTRACT_PRICE,
        ledger: 12_345,
        payer: SAMPLE_BUYER,
        receipt_id: "rcpt-01928374",
        recorded_at: 12_345,
        resource_id: "res-receipt-1",
        state,
        tx_hash: SAMPLE_TX_HASH_128,
      };
      const decoded = roundTripSpec<PaymentReceipt>(
        udtType("PaymentReceipt"),
        paymentReceipt,
      ).decoded;
      expect(decoded).toEqual({
        ...paymentReceipt,
        state: { tag: state.tag },
      });
    }
  });

  it("serializes and deserializes RegistryInfo, CatalogPage, IdPage, FlagDetails, Batch, and Anchor structs", () => {
    const networkIdBytes = Buffer.alloc(32, 0x3b);
    const registryInfo: RegistryInfo = {
      name: "mindvault-registry",
      network_id: networkIdBytes,
      resource_schema_version: 1,
      version: "0.1.0",
    };
    const decodedInfo = roundTripSpec<RegistryInfo>(udtType("RegistryInfo"), registryInfo).decoded;
    expect(decodedInfo.name).toBe("mindvault-registry");
    expect(Buffer.from(decodedInfo.network_id)).toEqual(networkIdBytes);
    expect(decodedInfo.resource_schema_version).toBe(1);
    expect(decodedInfo.version).toBe("0.1.0");

    const contractVersion: ContractVersion = {
      crate_version: "0.1.0",
      resource_schema_version: 1,
    };
    expect(
      roundTripSpec<ContractVersion>(udtType("ContractVersion"), contractVersion).decoded,
    ).toEqual(contractVersion);

    const item: Resource = {
      content_hash: undefined,
      created_at: 1,
      creator: SAMPLE_CREATOR,
      dispute_flag: { tag: "NoFlag", values: undefined },
      frozen: false,
      id: "page-item-1",
      listed: true,
      metadata: "ipfs://item1",
      metadata_frozen_at: undefined,
      price: 10_000_000n,
      royalty_recipient: undefined,
      schema_version: 1,
      state: { tag: "Listed", values: undefined },
      tags: ["ml"],
      updated_at: 1,
      verified: { tag: "Verified", values: undefined },
      version: 1,
    };

    const catalogPage: CatalogPage = { items: [item], next_cursor: 20 };
    const decodedCatalogPage = roundTripSpec<CatalogPage>(
      udtType("CatalogPage"),
      catalogPage,
    ).decoded;
    expect(decodedCatalogPage.items).toHaveLength(1);
    expect(decodedCatalogPage.items[0].price).toBe(10_000_000n);
    expect(decodedCatalogPage.next_cursor).toBe(20);

    const idPage: IdPage = {
      items: [item],
      next_cursor: { tag: "After", values: [1, "page-item-1", 1] },
    };
    const decodedIdPage = roundTripSpec<IdPage>(udtType("IdPage"), idPage).decoded;
    expect(decodedIdPage.next_cursor).toEqual({
      tag: "After",
      values: [1, "page-item-1", 1],
    });

    const flagDetails: FlagDetails = {
      dispute_flag: { tag: "Flagged", values: [FlagReason.Malicious] },
      last_moderator: SAMPLE_CREATOR,
      reason_hash: SAMPLE_HASH_HEX_64,
    };
    expect(roundTripSpec<FlagDetails>(udtType("FlagDetails"), flagDetails).decoded).toEqual(
      flagDetails,
    );

    const batchItem: BatchRegisterItem = {
      content_hash: SAMPLE_HASH_HEX_64,
      id: "batch-1",
      metadata: "ipfs://batch-1",
      price: 7_500_000n,
      tags: ["nlp"],
    };
    expect(
      roundTripSpec<BatchRegisterItem>(udtType("BatchRegisterItem"), batchItem).decoded,
    ).toEqual(batchItem);

    const batchResult: BatchRegisterResult = {
      failed: [
        [1, 3],
        [4, 17],
      ],
      succeeded: ["batch-1", "batch-2"],
    };
    expect(
      roundTripSpec<BatchRegisterResult>(udtType("BatchRegisterResult"), batchResult).decoded,
    ).toEqual(batchResult);

    const anchorFailure: AnchorFailure = {
      buyer: SAMPLE_BUYER,
      ledger: 4444,
      reason: AnchorFailureReason.AttemptsExhausted,
      receipt_hash: SAMPLE_HASH_HEX_64,
      resource_id: "res-1",
    };
    expect(roundTripSpec<AnchorFailure>(udtType("AnchorFailure"), anchorFailure).decoded).toEqual(
      anchorFailure,
    );

    const anchorAttempts: AnchorAttempts = { attempts: 3, last_attempt_ledger: 4444 };
    expect(
      roundTripSpec<AnchorAttempts>(udtType("AnchorAttempts"), anchorAttempts).decoded,
    ).toEqual(anchorAttempts);
  });

  it("serializes and deserializes event payloads and remaining enums/unions", () => {
    const resourceStates: ResourceState["tag"][] = [
      "Listed",
      "Delisted",
      "Frozen",
      "Disputed",
      "Tombstoned",
    ];
    for (const tag of resourceStates) {
      expect(
        roundTripSpec<ResourceState>(udtType("ResourceState"), { tag, values: undefined }).decoded,
      ).toEqual({ tag });
    }

    const verificationStatuses: VerificationStatus["tag"][] = ["Pending", "Verified", "Rejected"];
    for (const tag of verificationStatuses) {
      expect(
        roundTripSpec<VerificationStatus>(udtType("VerificationStatus"), {
          tag,
          values: undefined,
        }).decoded,
      ).toEqual({ tag });
    }

    const cursors: IdCursor[] = [
      { tag: "Start", values: undefined },
      { tag: "After", values: [5, "res-5", 1024] },
      { tag: "End", values: undefined },
    ];
    for (const cursor of cursors) {
      const decoded = roundTripSpec<IdCursor>(udtType("IdCursor"), cursor).decoded;
      expect(decoded.tag).toBe(cursor.tag);
    }

    const feeDestinations: FeeDestination[] = [
      { tag: "None", values: undefined },
      { tag: "Burn", values: undefined },
      { tag: "Charity", values: [SAMPLE_CHARITY] },
    ];
    for (const dest of feeDestinations) {
      const decoded = roundTripSpec<FeeDestination>(udtType("FeeDestination"), dest).decoded;
      expect(decoded.tag).toBe(dest.tag);
    }

    expect(() => spec.nativeToScVal(99, udtType("LeaseTier"))).toThrow(TypeError);
    expect(() => spec.nativeToScVal(99, udtType("FlagReason"))).toThrow(TypeError);
    expect(() => spec.nativeToScVal(99, udtType("AnchorFailureReason"))).toThrow(TypeError);

    const priceUpdated: PriceUpdated = {
      id: "res-1",
      new_price: BEYOND_MAX_SAFE_INT,
      old_price: 5_000_000n,
      updater: SAMPLE_CREATOR,
    };
    expect(roundTripSpec<PriceUpdated>(udtType("PriceUpdated"), priceUpdated).decoded).toEqual(
      priceUpdated,
    );

    const registerEvent: RegisterEvent = {
      content_hash: undefined,
      creator: SAMPLE_CREATOR,
      id: "res-1",
      listed: true,
      metadata: "ipfs://meta",
      price: 5_000_000n,
      tags: ["data"],
    };
    expect(roundTripSpec<RegisterEvent>(udtType("RegisterEvent"), registerEvent).decoded).toEqual({
      ...registerEvent,
      content_hash: null,
    });

    const flagEvent: FlagEvent = {
      id: "res-1",
      moderator: SAMPLE_CREATOR,
      reason: FlagReason.Spam,
    };
    expect(roundTripSpec<FlagEvent>(udtType("FlagEvent"), flagEvent).decoded).toEqual(flagEvent);

    const metadataEvent: MetadataUpdateEvent = {
      id: "res-1",
      new_metadata: "ipfs://new",
      old_metadata: "ipfs://old",
    };
    expect(
      roundTripSpec<MetadataUpdateEvent>(udtType("MetadataUpdateEvent"), metadataEvent).decoded,
    ).toEqual(metadataEvent);

    const delistEvent: EmergencyDelistEvent = {
      admin: SAMPLE_CREATOR,
      id: "res-1",
      reason: "DMCA takedown",
    };
    expect(
      roundTripSpec<EmergencyDelistEvent>(udtType("EmergencyDelistEvent"), delistEvent).decoded,
    ).toEqual(delistEvent);

    const feeUpdated: FeeConfigUpdated = {
      new_config: { fee_recipient: SAMPLE_CREATOR, platform_fee_bps: 100, royalty_bps: 200 },
      old_config: { tag: "None", values: undefined },
    };
    expect(
      roundTripSpec<FeeConfigUpdated>(udtType("FeeConfigUpdated"), feeUpdated).decoded,
    ).toEqual({
      new_config: feeUpdated.new_config,
      old_config: { tag: "None" },
    });

    const feeDestUpdated: FeeDestinationUpdated = {
      ledger: 500,
      new_destination: { bps: 100, destination: { tag: "Burn", values: undefined } },
      old_destination: { bps: 0, destination: { tag: "None", values: undefined } },
    };
    expect(
      roundTripSpec<FeeDestinationUpdated>(udtType("FeeDestinationUpdated"), feeDestUpdated)
        .decoded,
    ).toEqual({
      ledger: 500,
      new_destination: { bps: 100, destination: { tag: "Burn" } },
      old_destination: { bps: 0, destination: { tag: "None" } },
    });

    const rotation: VerifierRotation = {
      ledger: 888,
      new_verifier: SAMPLE_BUYER,
      old_verifier: SAMPLE_CREATOR,
    };
    expect(roundTripSpec<VerifierRotation>(udtType("VerifierRotation"), rotation).decoded).toEqual(
      rotation,
    );

    const tagPop: TagPopularity = { count: 42, tag: "soroban" };
    expect(roundTripSpec<TagPopularity>(udtType("TagPopularity"), tagPop).decoded).toEqual(tagPop);

    const batchPrice: BatchPriceUpdate = { id: "res-1", new_price: 9_000_000n };
    expect(
      roundTripSpec<BatchPriceUpdate>(udtType("BatchPriceUpdate"), batchPrice).decoded,
    ).toEqual(batchPrice);

    const disputeFlag: DisputeFlag = { tag: "Flagged", values: [FlagReason.Other] };
    expect(roundTripSpec<DisputeFlag>(udtType("DisputeFlag"), disputeFlag).decoded).toEqual(
      disputeFlag,
    );
  });
});

describe("generated Client spec encoders and result decoders", () => {
  it("encodes complex method arguments via spec.funcArgsToScVals", () => {
    const registerArgs = spec.funcArgsToScVals("register", {
      creator: SAMPLE_CREATOR,
      id: "res-enc-1",
      price: BEYOND_MAX_SAFE_INT,
      metadata: "ipfs://QmEnc",
      tags: ["ai", "x402"],
    });
    expect(registerArgs).toHaveLength(5);
    expect(Address.fromScVal(registerArgs[0]).toString()).toBe(SAMPLE_CREATOR);
    expect(scValToNative(registerArgs[1])).toBe("res-enc-1");
    expect(scValToNative(registerArgs[2])).toBe(BEYOND_MAX_SAFE_INT);
    expect(scValToNative(registerArgs[3])).toBe("ipfs://QmEnc");
    expect(scValToNative(registerArgs[4])).toEqual(["ai", "x402"]);

    const memoDigest = Buffer.alloc(32, 0x7f);
    const memoArgsWithHash = spec.funcArgsToScVals("register_with_memo", {
      creator: SAMPLE_CREATOR,
      id: "res-memo-1",
      price: 5_000_000n,
      metadata: "ipfs://QmMemo",
      tags: ["memo"],
      memo_hash: memoDigest,
    });
    expect(memoArgsWithHash).toHaveLength(6);
    expect(Buffer.from(scValToNative(memoArgsWithHash[5]) as Uint8Array)).toEqual(memoDigest);

    const memoArgsNoHash = spec.funcArgsToScVals("register_with_memo", {
      creator: SAMPLE_CREATOR,
      id: "res-memo-2",
      price: 5_000_000n,
      metadata: "ipfs://QmMemo2",
      tags: [],
      memo_hash: undefined,
    });
    expect(memoArgsNoHash[5].switch()).toBe(xdr.ScValType.scvVoid());

    const pauseArgs = spec.funcArgsToScVals("set_paused_until", {
      admin: SAMPLE_CREATOR,
      pause_until: U64_MAX,
    });
    expect(pauseArgs[1].switch()).toBe(xdr.ScValType.scvU64());
    expect(scValToNative(pauseArgs[1])).toBe(U64_MAX);

    const leaseArgs = spec.funcArgsToScVals("buy_lease", {
      holder: SAMPLE_BUYER,
      resource_id: "res-lease-1",
      tier: LeaseTier.Week,
      amount: 100_000_000n,
      tx_hash: SAMPLE_TX_HASH_128,
    });
    expect(leaseArgs).toHaveLength(5);
    expect(scValToNative(leaseArgs[2])).toBe(LeaseTier.Week);
    expect(scValToNative(leaseArgs[3])).toBe(100_000_000n);

    const feeArgs = spec.funcArgsToScVals("set_fee_config", {
      config: {
        fee_recipient: SAMPLE_CREATOR,
        platform_fee_bps: 250,
        royalty_bps: 500,
      },
    });
    expect(feeArgs).toHaveLength(1);
    expect(feeArgs[0].switch()).toBe(xdr.ScValType.scvMap());

    const pageArgs = spec.funcArgsToScVals("list_by_creator_page", {
      creator: SAMPLE_CREATOR,
      cursor: { tag: "After", values: [2, "res-2", 42] },
      limit: 10,
    });
    expect(pageArgs).toHaveLength(3);
    expect(pageArgs[1].switch()).toBe(xdr.ScValType.scvVec());
  });

  it("decodes Result<T>, Option<T>, and contract ScError via spec.funcResToNative", () => {
    const sampleResource: Resource = {
      content_hash: SAMPLE_HASH_HEX_64,
      created_at: 10,
      creator: SAMPLE_CREATOR,
      dispute_flag: { tag: "NoFlag", values: undefined },
      frozen: false,
      id: "res-dec-1",
      listed: true,
      metadata: "ipfs://dec-1",
      metadata_frozen_at: undefined,
      price: BEYOND_MAX_SAFE_INT,
      royalty_recipient: undefined,
      schema_version: 1,
      state: { tag: "Listed", values: undefined },
      tags: ["research"],
      updated_at: 10,
      verified: { tag: "Verified", values: undefined },
      version: 1,
    };

    const resourceScv = spec.nativeToScVal(sampleResource, udtType("Resource"));
    const okGet = spec.funcResToNative("get", resourceScv.toXDR("base64"));
    expect(okGet.isOk()).toBe(true);
    expect(okGet.unwrap().price).toBe(BEYOND_MAX_SAFE_INT);
    expect(okGet.unwrap().content_hash).toBe(SAMPLE_HASH_HEX_64);

    const errScv = xdr.ScVal.scvError(xdr.ScError.sceContract(2));
    const errGet = spec.funcResToNative("get", errScv);
    expect(errGet.isErr()).toBe(true);

    const pauseSome = spec.funcResToNative(
      "pause_until",
      spec.nativeToScVal(U64_MAX, optionType(xdr.ScSpecTypeDef.scSpecTypeU64())),
    );
    expect(pauseSome).toBe(U64_MAX);
    expect(spec.funcResToNative("pause_until", xdr.ScVal.scvVoid())).toBeNull();

    const memoBytes = Buffer.alloc(32, 0xcd);
    const memoDecoded = spec.funcResToNative(
      "get_memo_hash",
      spec.nativeToScVal(memoBytes, optionType(bytesNType(32))),
    );
    expect(Buffer.from(memoDecoded)).toEqual(memoBytes);
    expect(spec.funcResToNative("get_memo_hash", xdr.ScVal.scvVoid())).toBeNull();

    const receiptAnchor: PurchaseReceiptAnchor = {
      buyer: SAMPLE_BUYER,
      ledger: 777,
      receipt_hash: SAMPLE_HASH_HEX_64,
      resource_id: "res-dec-1",
    };
    const okReceipt = spec.funcResToNative(
      "get_purchase_receipt",
      spec.nativeToScVal(receiptAnchor, udtType("PurchaseReceiptAnchor")),
    );
    expect(okReceipt.isOk()).toBe(true);
    expect(okReceipt.unwrap()).toEqual(receiptAnchor);
  });
});

describe("BigInt precision and JSON serialization safety", () => {
  it("preserves integers above Number.MAX_SAFE_INTEGER without silent precision loss", () => {
    const precisePrice = 9_007_199_254_740_993n;
    expect(BigInt(Number(precisePrice))).not.toBe(precisePrice);

    const { decoded } = roundTripSpec<bigint>(xdr.ScSpecTypeDef.scSpecTypeI128(), precisePrice);
    expect(decoded).toBe(precisePrice);
    expect(decoded.toString()).toBe("9007199254740993");
  });

  it("exposes BigInt values cleanly to explicit BigInt-aware JSON serializers", () => {
    const lease: Lease = {
      amount: BEYOND_MAX_SAFE_INT,
      expiry_ledger: 1200,
      holder: SAMPLE_BUYER,
      recorded_at: 480,
      resource_id: "res-json",
      start_ledger: 480,
      state: { tag: "Active", values: undefined },
      tier: LeaseTier.Hour,
      tx_hash: SAMPLE_TX_HASH_128,
    };

    const { decoded } = roundTripSpec<Lease>(udtType("Lease"), lease);
    expect(typeof decoded.amount).toBe("bigint");

    // Plain JSON.stringify rejects unadapted BigInt rather than silently truncating it.
    expect(() => JSON.stringify(decoded)).toThrow(TypeError);

    // BigInt-safe JSON serialization preserves exact decimal precision without crashing.
    const serialized = bigIntSafeJsonStringify(decoded);
    const parsed = JSON.parse(serialized) as { amount: string; resource_id: string };
    expect(parsed.amount).toBe(BEYOND_MAX_SAFE_INT.toString());
    expect(parsed.resource_id).toBe("res-json");
  });
});
