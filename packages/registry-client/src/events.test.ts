import { describe, expect, it } from "vitest";
import { Address, Keypair, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import {
  SUPPORTED_EVENT_TOPICS,
  decodeContractEvent,
  isUnknownRegistryEvent,
  type DecodedRegistryEvent,
} from "./events.js";

const CREATOR = Keypair.random().publicKey();
const NEW_OWNER = Keypair.random().publicKey();
const PAYER = Keypair.random().publicKey();
const ADMIN = Keypair.random().publicKey();
const MODERATOR = Keypair.random().publicKey();

function scMap(entries: Record<string, xdr.ScVal>): xdr.ScVal {
  const sorted = Object.keys(entries)
    .sort()
    .map(
      (key) =>
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol(key),
          val: entries[key],
        }),
    );
  return xdr.ScVal.scvMap(sorted);
}

function scI128(value: bigint): xdr.ScVal {
  return nativeToScVal(value, { type: "i128" });
}

function scAddr(addr: string): xdr.ScVal {
  return new Address(addr).toScVal();
}

function scEnum(variant: string): xdr.ScVal {
  return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(variant)]);
}

function roundTripBuffers(topics: xdr.ScVal[], value: xdr.ScVal): DecodedRegistryEvent {
  return decodeContractEvent(
    topics.map((t) => t.toXDR()),
    value.toXDR(),
  );
}

function roundTripBase64(topics: xdr.ScVal[], value: xdr.ScVal): DecodedRegistryEvent {
  return decodeContractEvent(
    topics.map((t) => t.toXDR("base64")),
    value.toXDR("base64"),
  );
}

describe("decodeContractEvent", () => {
  it("exports all 12 supported event topics", () => {
    expect(SUPPORTED_EVENT_TOPICS).toEqual([
      "register",
      "setprice",
      "updmeta",
      "settags",
      "transfer",
      "setlisted",
      "verify",
      "tombstone",
      "dispute",
      "payment",
      "refund",
      "lease",
    ]);
  });

  it("decodes register events from raw XDR buffers and base64 strings", () => {
    const topics = [xdr.ScVal.scvSymbol("register"), xdr.ScVal.scvString("res-1")];
    const value = scMap({
      content_hash: xdr.ScVal.scvString("sha256:abc123"),
      creator: scAddr(CREATOR),
      id: xdr.ScVal.scvString("res-1"),
      listed: xdr.ScVal.scvBool(true),
      metadata: xdr.ScVal.scvString("ipfs://QmTest"),
      price: scI128(5_000_000n),
      tags: xdr.ScVal.scvVec([xdr.ScVal.scvString("ai"), xdr.ScVal.scvString("dataset")]),
    });

    const expected = {
      type: "register",
      resourceId: "res-1",
      creator: CREATOR,
      price: 5_000_000n,
      metadata: "ipfs://QmTest",
      listed: true,
      tags: ["ai", "dataset"],
      contentHash: "sha256:abc123",
    };

    expect(decodeContractEvent(topics, value)).toEqual(expected);
    expect(roundTripBuffers(topics, value)).toEqual(expected);
    expect(roundTripBase64(topics, value)).toEqual(expected);
  });

  it("decodes register events when content_hash is Option::None (scvVoid)", () => {
    const topics = [xdr.ScVal.scvSymbol("register"), xdr.ScVal.scvString("res-2")];
    const value = scMap({
      content_hash: xdr.ScVal.scvVoid(),
      creator: scAddr(CREATOR),
      id: xdr.ScVal.scvString("res-2"),
      listed: xdr.ScVal.scvBool(false),
      metadata: xdr.ScVal.scvString("https://example.com/meta.json"),
      price: scI128(10_000_000n),
      tags: xdr.ScVal.scvVec([]),
    });

    const event = roundTripBuffers(topics, value);
    expect(event).toEqual({
      type: "register",
      resourceId: "res-2",
      creator: CREATOR,
      price: 10_000_000n,
      metadata: "https://example.com/meta.json",
      listed: false,
      tags: [],
      contentHash: null,
    });
  });

  it("decodes setprice PriceUpdated events and legacy i128 payloads", () => {
    const topics = [xdr.ScVal.scvSymbol("setprice")];
    const value = scMap({
      id: xdr.ScVal.scvString("res-price"),
      new_price: scI128(25_000_000n),
      old_price: scI128(10_000_000n),
      updater: scAddr(CREATOR),
    });

    expect(roundTripBuffers(topics, value)).toEqual({
      type: "setprice",
      resourceId: "res-price",
      oldPrice: 10_000_000n,
      newPrice: 25_000_000n,
      updater: CREATOR,
    });

    const legacyTopics = [xdr.ScVal.scvSymbol("setprice"), xdr.ScVal.scvString("res-legacy")];
    expect(roundTripBuffers(legacyTopics, scI128(42_000_000n))).toEqual({
      type: "setprice",
      resourceId: "res-legacy",
      oldPrice: null,
      newPrice: 42_000_000n,
      updater: null,
    });
  });

  it("decodes updmeta MetadataUpdateEvent payloads", () => {
    const topics = [xdr.ScVal.scvSymbol("updmeta"), xdr.ScVal.scvString("res-meta")];
    const value = scMap({
      id: xdr.ScVal.scvString("res-meta"),
      new_metadata: xdr.ScVal.scvString("ipfs://QmNew"),
      old_metadata: xdr.ScVal.scvString("ipfs://QmOld"),
    });

    expect(roundTripBuffers(topics, value)).toEqual({
      type: "updmeta",
      resourceId: "res-meta",
      oldMetadata: "ipfs://QmOld",
      newMetadata: "ipfs://QmNew",
    });
  });

  it("decodes settags tuple payloads", () => {
    const topics = [xdr.ScVal.scvSymbol("settags"), xdr.ScVal.scvString("res-tags")];
    const value = xdr.ScVal.scvVec([
      xdr.ScVal.scvVec([xdr.ScVal.scvString("old")]),
      xdr.ScVal.scvVec([xdr.ScVal.scvString("new"), xdr.ScVal.scvString("api")]),
    ]);

    expect(roundTripBuffers(topics, value)).toEqual({
      type: "settags",
      resourceId: "res-tags",
      prevTags: ["old"],
      nextTags: ["new", "api"],
    });
  });

  it("decodes transfer tuple events and legacy single-address events", () => {
    const topics = [xdr.ScVal.scvSymbol("transfer"), xdr.ScVal.scvString("res-xfer")];
    const tupleValue = xdr.ScVal.scvVec([scAddr(CREATOR), scAddr(NEW_OWNER)]);

    expect(roundTripBuffers(topics, tupleValue)).toEqual({
      type: "transfer",
      resourceId: "res-xfer",
      previousOwner: CREATOR,
      newOwner: NEW_OWNER,
    });

    expect(roundTripBuffers(topics, scAddr(NEW_OWNER))).toEqual({
      type: "transfer",
      resourceId: "res-xfer",
      previousOwner: null,
      newOwner: NEW_OWNER,
    });
  });

  it("decodes setlisted tuple events and legacy single-bool events", () => {
    const topics = [xdr.ScVal.scvSymbol("setlisted"), xdr.ScVal.scvString("res-list")];
    const tupleValue = xdr.ScVal.scvVec([xdr.ScVal.scvBool(true), xdr.ScVal.scvBool(false)]);

    expect(roundTripBuffers(topics, tupleValue)).toEqual({
      type: "setlisted",
      resourceId: "res-list",
      oldListed: true,
      newListed: false,
    });

    expect(roundTripBuffers(topics, xdr.ScVal.scvBool(true))).toEqual({
      type: "setlisted",
      resourceId: "res-list",
      oldListed: null,
      newListed: true,
    });
  });

  it("decodes verify events with and without an attestation hash", () => {
    const topics = [xdr.ScVal.scvSymbol("verify"), xdr.ScVal.scvString("res-ver")];
    const withHash = xdr.ScVal.scvVec([
      scEnum("Pending"),
      scEnum("Verified"),
      xdr.ScVal.scvString("sha256:attest1"),
    ]);

    expect(roundTripBuffers(topics, withHash)).toEqual({
      type: "verify",
      resourceId: "res-ver",
      oldStatus: "Pending",
      newStatus: "Verified",
      attestationHash: "sha256:attest1",
    });

    const withoutHash = xdr.ScVal.scvVec([
      scEnum("Verified"),
      scEnum("Revoked"),
      xdr.ScVal.scvVoid(),
    ]);

    expect(roundTripBuffers(topics, withoutHash)).toEqual({
      type: "verify",
      resourceId: "res-ver",
      oldStatus: "Verified",
      newStatus: "Revoked",
      attestationHash: null,
    });
  });

  it("decodes tombstone events from void, address, or struct payloads", () => {
    const topics = [xdr.ScVal.scvSymbol("tombstone"), xdr.ScVal.scvString("res-tomb")];

    expect(roundTripBuffers(topics, xdr.ScVal.scvVoid())).toEqual({
      type: "tombstone",
      resourceId: "res-tomb",
      admin: null,
    });

    expect(roundTripBuffers(topics, scAddr(ADMIN))).toEqual({
      type: "tombstone",
      resourceId: "res-tomb",
      admin: ADMIN,
    });

    expect(
      roundTripBuffers(
        [xdr.ScVal.scvSymbol("tombstone")],
        scMap({ id: xdr.ScVal.scvString("res-tomb"), admin: scAddr(ADMIN) }),
      ),
    ).toEqual({
      type: "tombstone",
      resourceId: "res-tomb",
      admin: ADMIN,
    });
  });

  it("decodes dispute events from struct, tuple, and void payloads", () => {
    const topics = [xdr.ScVal.scvSymbol("dispute"), xdr.ScVal.scvString("res-disp")];
    const mapValue = scMap({
      action: xdr.ScVal.scvString("opened"),
      id: xdr.ScVal.scvString("res-disp"),
      moderator: scAddr(MODERATOR),
      reason: xdr.ScVal.scvU32(1), // FlagReason::Copyright
    });

    expect(roundTripBuffers(topics, mapValue)).toEqual({
      type: "dispute",
      resourceId: "res-disp",
      actor: MODERATOR,
      reason: "Copyright",
      action: "opened",
    });

    expect(roundTripBuffers(topics, xdr.ScVal.scvVoid())).toEqual({
      type: "dispute",
      resourceId: "res-disp",
      actor: null,
      reason: null,
      action: null,
    });
  });

  it("decodes payment PaymentReceipt events", () => {
    const topics = [xdr.ScVal.scvSymbol("payment"), xdr.ScVal.scvString("rcpt-1")];
    const value = scMap({
      amount: scI128(5_000_000n),
      ledger: xdr.ScVal.scvU32(12345),
      payer: scAddr(PAYER),
      receipt_id: xdr.ScVal.scvString("rcpt-1"),
      recorded_at: xdr.ScVal.scvU32(12345),
      resource_id: xdr.ScVal.scvString("res-pay"),
      state: scEnum("Escrowed"),
      tx_hash: xdr.ScVal.scvString("a".repeat(64)),
    });

    expect(roundTripBuffers(topics, value)).toEqual({
      type: "payment",
      receiptId: "rcpt-1",
      resourceId: "res-pay",
      payer: PAYER,
      amount: 5_000_000n,
      state: "Escrowed",
      txHash: "a".repeat(64),
      recordedAt: 12345,
      ledger: 12345,
    });
  });

  it("decodes refund RefundReceipt events", () => {
    const topics = [xdr.ScVal.scvSymbol("refund"), xdr.ScVal.scvString("ref-1")];
    const value = scMap({
      admin_override: xdr.ScVal.scvBool(false),
      amount: scI128(2_000_000n),
      initiated_by: scAddr(CREATOR),
      payment_receipt_id: xdr.ScVal.scvString("rcpt-1"),
      reason_hash: xdr.ScVal.scvString("b".repeat(64)),
      recipient: scAddr(PAYER),
      recorded_at: xdr.ScVal.scvU32(12399),
      refund_id: xdr.ScVal.scvString("ref-1"),
      remaining_balance: scI128(3_000_000n),
      resource_id: xdr.ScVal.scvString("res-pay"),
      tx_hash: xdr.ScVal.scvString("c".repeat(64)),
    });

    expect(roundTripBuffers(topics, value)).toEqual({
      type: "refund",
      refundId: "ref-1",
      paymentReceiptId: "rcpt-1",
      resourceId: "res-pay",
      recipient: PAYER,
      amount: 2_000_000n,
      txHash: "c".repeat(64),
      initiatedBy: CREATOR,
      recordedAt: 12399,
      adminOverride: false,
      remainingBalance: 3_000_000n,
      reasonHash: "b".repeat(64),
    });
  });

  it("decodes lease Lease events", () => {
    const topics = [xdr.ScVal.scvSymbol("lease"), xdr.ScVal.scvString("res-lease")];
    const value = scMap({
      amount: scI128(25_000_000n),
      expiry_ledger: xdr.ScVal.scvU32(30000),
      holder: scAddr(PAYER),
      recorded_at: xdr.ScVal.scvU32(12720),
      resource_id: xdr.ScVal.scvString("res-lease"),
      start_ledger: xdr.ScVal.scvU32(12720),
      state: scEnum("Active"),
      tier: xdr.ScVal.scvU32(1), // LeaseTier::Day
      tx_hash: xdr.ScVal.scvString("d".repeat(64)),
    });

    expect(roundTripBuffers(topics, value)).toEqual({
      type: "lease",
      resourceId: "res-lease",
      holder: PAYER,
      tier: "Day",
      startLedger: 12720,
      expiryLedger: 30000,
      amount: 25_000_000n,
      txHash: "d".repeat(64),
      state: "Active",
      recordedAt: 12720,
    });
  });

  it("decodes topics passed as a single ScValVec", () => {
    const topicsVec = xdr.ScVal.scvVec([
      xdr.ScVal.scvSymbol("setlisted"),
      xdr.ScVal.scvString("res-vec"),
    ]);
    const value = xdr.ScVal.scvVec([xdr.ScVal.scvBool(false), xdr.ScVal.scvBool(true)]);

    expect(decodeContractEvent(topicsVec.toXDR(), value.toXDR())).toEqual({
      type: "setlisted",
      resourceId: "res-vec",
      oldListed: false,
      newListed: true,
    });
  });

  describe("unknown and malformed event resilience", () => {
    it("returns UnknownRegistryEvent for unknown or future topics without throwing", () => {
      const topics = [xdr.ScVal.scvSymbol("future_v2_event"), xdr.ScVal.scvString("res-1")];
      const value = scMap({ version: xdr.ScVal.scvU32(2) });

      const result = roundTripBuffers(topics, value);
      expect(isUnknownRegistryEvent(result)).toBe(true);
      expect(result).toEqual({
        type: "unknown",
        topic: "future_v2_event",
        topics: ["future_v2_event", "res-1"],
        rawValue: { version: 2 },
        reason: "unknown_topic",
      });
    });

    it("returns UnknownRegistryEvent when topics are empty or non-string", () => {
      const emptyResult = decodeContractEvent([], xdr.ScVal.scvVoid());
      expect(emptyResult.type).toBe("unknown");
      if (isUnknownRegistryEvent(emptyResult)) {
        expect(emptyResult.reason).toBe("missing_topic");
        expect(emptyResult.topic).toBeNull();
      }

      const numericTopic = decodeContractEvent([xdr.ScVal.scvU32(99)], xdr.ScVal.scvVoid());
      expect(numericTopic.type).toBe("unknown");
      if (isUnknownRegistryEvent(numericTopic)) {
        expect(numericTopic.reason).toBe("missing_topic");
      }
    });

    it("returns UnknownRegistryEvent on corrupt XDR or invalid base64 without throwing", () => {
      const corruptBytes = decodeContractEvent(
        [new Uint8Array([0xff, 0x00, 0x01])],
        new Uint8Array([0x01]),
      );
      expect(corruptBytes).toEqual({
        type: "unknown",
        topic: null,
        topics: [],
        rawValue: null,
        reason: "invalid_xdr",
      });

      const emptyBase64 = decodeContractEvent([""], "");
      expect(emptyBase64.type).toBe("unknown");
      if (isUnknownRegistryEvent(emptyBase64)) {
        expect(emptyBase64.reason).toBe("invalid_xdr");
      }
    });

    it("returns UnknownRegistryEvent when payload fails strict runtime validation", () => {
      // Missing required fields in register
      const badRegister = roundTripBuffers(
        [xdr.ScVal.scvSymbol("register"), xdr.ScVal.scvString("res-1")],
        scMap({ id: xdr.ScVal.scvString("res-1") }),
      );
      expect(isUnknownRegistryEvent(badRegister)).toBe(true);
      if (isUnknownRegistryEvent(badRegister)) {
        expect(badRegister.topic).toBe("register");
        expect(badRegister.reason).toBe("invalid_payload");
      }

      // Topic/payload resource ID mismatch
      const idMismatch = roundTripBuffers(
        [xdr.ScVal.scvSymbol("updmeta"), xdr.ScVal.scvString("res-a")],
        scMap({
          id: xdr.ScVal.scvString("res-b"),
          new_metadata: xdr.ScVal.scvString("ipfs://new"),
          old_metadata: xdr.ScVal.scvString("ipfs://old"),
        }),
      );
      expect(isUnknownRegistryEvent(idMismatch)).toBe(true);
      if (isUnknownRegistryEvent(idMismatch)) {
        expect(idMismatch.reason).toBe("invalid_payload");
      }

      // Invalid enum variant in verify
      const badVerify = roundTripBuffers(
        [xdr.ScVal.scvSymbol("verify"), xdr.ScVal.scvString("res-1")],
        xdr.ScVal.scvVec([scEnum("Pending"), scEnum("BogusStatus")]),
      );
      expect(isUnknownRegistryEvent(badVerify)).toBe(true);

      // Invalid lease tier discriminant
      const badLease = roundTripBuffers(
        [xdr.ScVal.scvSymbol("lease"), xdr.ScVal.scvString("res-1")],
        scMap({
          amount: scI128(100n),
          expiry_ledger: xdr.ScVal.scvU32(200),
          holder: scAddr(PAYER),
          recorded_at: xdr.ScVal.scvU32(100),
          resource_id: xdr.ScVal.scvString("res-1"),
          start_ledger: xdr.ScVal.scvU32(100),
          state: scEnum("Active"),
          tier: xdr.ScVal.scvU32(99),
          tx_hash: xdr.ScVal.scvString("tx-1"),
        }),
      );
      expect(isUnknownRegistryEvent(badLease)).toBe(true);

      // Non-address string where an address is required in transfer
      const badTransfer = roundTripBuffers(
        [xdr.ScVal.scvSymbol("transfer"), xdr.ScVal.scvString("res-1")],
        xdr.ScVal.scvVec([xdr.ScVal.scvString("not-a-stellar-key"), scAddr(NEW_OWNER)]),
      );
      expect(isUnknownRegistryEvent(badTransfer)).toBe(true);
    });
  });
});
