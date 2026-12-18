import { Buffer } from "buffer";
import { StrKey, scValToNative, xdr } from "@stellar/stellar-sdk";

/**
 * Accepted XDR inputs for topics and event values:
 * - a live `xdr.ScVal` instance (e.g. from Soroban RPC `getEvents`)
 * - a base64-encoded XDR string
 * - raw XDR bytes (`Uint8Array` / `Buffer`)
 */
export type ScValInput = xdr.ScVal | string | Uint8Array;

/** Topics list (or a single `ScValVec` wrapping topics). */
export type TopicsInput = ReadonlyArray<ScValInput> | ScValInput;

export type VerificationStatusName = "Pending" | "Verified" | "Rejected" | "Revoked";
export type PaymentStateName = "Escrowed" | "Settled";
export type LeaseTierName = "Hour" | "Day" | "Week";
export type LeaseStateName = "Pending" | "Active" | "Revoked";
export type DisputeReasonName = "Spam" | "Copyright" | "Malicious" | "Other";

export const SUPPORTED_EVENT_TOPICS = [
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
] as const;

export type SupportedEventTopic = (typeof SUPPORTED_EVENT_TOPICS)[number];

export interface RegisterContractEvent {
  type: "register";
  resourceId: string;
  creator: string;
  price: bigint;
  metadata: string;
  listed: boolean;
  tags: string[];
  contentHash: string | null;
}

export interface SetPriceContractEvent {
  type: "setprice";
  resourceId: string;
  oldPrice: bigint | null;
  newPrice: bigint;
  updater: string | null;
}

export interface UpdateMetadataContractEvent {
  type: "updmeta";
  resourceId: string;
  oldMetadata: string;
  newMetadata: string;
}

export interface SetTagsContractEvent {
  type: "settags";
  resourceId: string;
  prevTags: string[];
  nextTags: string[];
}

export interface TransferContractEvent {
  type: "transfer";
  resourceId: string;
  previousOwner: string | null;
  newOwner: string;
}

export interface SetListedContractEvent {
  type: "setlisted";
  resourceId: string;
  oldListed: boolean | null;
  newListed: boolean;
}

export interface VerifyContractEvent {
  type: "verify";
  resourceId: string;
  oldStatus: VerificationStatusName;
  newStatus: VerificationStatusName;
  attestationHash: string | null;
}

export interface TombstoneContractEvent {
  type: "tombstone";
  resourceId: string;
  admin: string | null;
}

export interface DisputeContractEvent {
  type: "dispute";
  resourceId: string;
  actor: string | null;
  reason: DisputeReasonName | string | null;
  action: string | null;
}

export interface PaymentContractEvent {
  type: "payment";
  receiptId: string;
  resourceId: string;
  payer: string;
  amount: bigint;
  state: PaymentStateName;
  txHash: string;
  recordedAt: number;
  ledger: number | null;
}

export interface RefundContractEvent {
  type: "refund";
  refundId: string;
  paymentReceiptId: string;
  resourceId: string;
  recipient: string;
  amount: bigint;
  txHash: string;
  initiatedBy: string;
  recordedAt: number;
  adminOverride: boolean;
  remainingBalance: bigint;
  reasonHash: string | null;
}

export interface LeaseContractEvent {
  type: "lease";
  resourceId: string;
  holder: string;
  tier: LeaseTierName;
  startLedger: number;
  expiryLedger: number;
  amount: bigint;
  txHash: string;
  state: LeaseStateName;
  recordedAt: number;
}

export type VaultRegistryEvent =
  | RegisterContractEvent
  | SetPriceContractEvent
  | UpdateMetadataContractEvent
  | SetTagsContractEvent
  | TransferContractEvent
  | SetListedContractEvent
  | VerifyContractEvent
  | TombstoneContractEvent
  | DisputeContractEvent
  | PaymentContractEvent
  | RefundContractEvent
  | LeaseContractEvent;

export type UnknownEventReason =
  | "missing_topic"
  | "invalid_xdr"
  | "unknown_topic"
  | "invalid_payload";

export interface UnknownRegistryEvent {
  type: "unknown";
  topic: string | null;
  topics: unknown[];
  rawValue: unknown;
  reason: UnknownEventReason;
}

export type DecodedRegistryEvent = VaultRegistryEvent | UnknownRegistryEvent;

const INVALID = Symbol("invalid");

const VERIFICATION_STATUSES: readonly VerificationStatusName[] = [
  "Pending",
  "Verified",
  "Rejected",
  "Revoked",
];
const PAYMENT_STATES: readonly PaymentStateName[] = ["Escrowed", "Settled"];
const LEASE_TIERS: readonly LeaseTierName[] = ["Hour", "Day", "Week"];
const LEASE_STATES: readonly LeaseStateName[] = ["Pending", "Active", "Revoked"];
const DISPUTE_REASONS: readonly DisputeReasonName[] = ["Spam", "Copyright", "Malicious", "Other"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isScValInstance(value: unknown): value is xdr.ScVal {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as xdr.ScVal).switch === "function" &&
    typeof (value as xdr.ScVal).toXDR === "function"
  );
}

function toScVal(input: ScValInput): xdr.ScVal {
  if (typeof input === "string") {
    if (input.length === 0) {
      throw new Error("Empty base64 XDR string");
    }
    return xdr.ScVal.fromXDR(input, "base64");
  }
  if (input instanceof Uint8Array) {
    if (input.byteLength === 0) {
      throw new Error("Empty XDR byte buffer");
    }
    return xdr.ScVal.fromXDR(Buffer.from(input));
  }
  if (isScValInstance(input)) {
    return input;
  }
  throw new Error("Unsupported ScVal input");
}

function decodeScVal(input: ScValInput): unknown {
  return scValToNative(toScVal(input));
}

function decodeTopics(topicsXdr: TopicsInput): unknown[] {
  if (Array.isArray(topicsXdr)) {
    return topicsXdr.map((topic) => decodeScVal(topic));
  }
  const decoded = decodeScVal(topicsXdr as ScValInput);
  return Array.isArray(decoded) ? decoded : [decoded];
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asOptionalString(value: unknown): string | null | typeof INVALID {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") return value;
  return INVALID;
}

function asBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function asBigInt(value: unknown): bigint | null {
  return typeof value === "bigint" ? value : null;
}

function asU32(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffff_ffff
    ? value
    : null;
}

function asOptionalU32(value: unknown): number | null | typeof INVALID {
  if (value === undefined || value === null) return null;
  const parsed = asU32(value);
  return parsed === null ? INVALID : parsed;
}

function asStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  for (const item of value) {
    if (typeof item !== "string") return null;
  }
  return [...value];
}

function asAddress(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (StrKey.isValidEd25519PublicKey(value) || StrKey.isValidContract(value)) {
    return value;
  }
  return null;
}

function asOptionalAddress(value: unknown): string | null | typeof INVALID {
  if (value === undefined || value === null) return null;
  const addr = asAddress(value);
  return addr === null ? INVALID : addr;
}

function asEnumVariant<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  if (typeof value === "string" && allowed.includes(value as T)) {
    return value as T;
  }
  if (Array.isArray(value) && value.length === 1 && typeof value[0] === "string") {
    const candidate = value[0];
    if (allowed.includes(candidate as T)) {
      return candidate as T;
    }
  }
  if (isRecord(value) && typeof value.tag === "string" && allowed.includes(value.tag as T)) {
    return value.tag as T;
  }
  return null;
}

function asIndexedEnum<T extends string>(value: unknown, ordered: readonly T[]): T | null {
  if (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value < ordered.length
  ) {
    return ordered[value];
  }
  return asEnumVariant(value, ordered);
}

function resolveEntityId(payloadId: unknown, topicId: string | null): string | null {
  const fromPayload = asNonEmptyString(payloadId);
  if (fromPayload === null) return null;
  if (topicId !== null && topicId !== fromPayload) return null;
  return fromPayload;
}

function makeUnknown(
  topic: string | null,
  topics: unknown[],
  rawValue: unknown,
  reason: UnknownEventReason,
): UnknownRegistryEvent {
  return {
    type: "unknown",
    topic,
    topics,
    rawValue,
    reason,
  };
}

function decodeRegister(topics: unknown[], value: unknown): RegisterContractEvent | null {
  if (!isRecord(value)) return null;
  const topicId = topics.length > 1 ? asNonEmptyString(topics[1]) : null;
  const resourceId = resolveEntityId(value.id, topicId);
  const creator = asAddress(value.creator);
  const price = asBigInt(value.price);
  const metadata = asNonEmptyString(value.metadata);
  const listed = asBoolean(value.listed);
  const tags = asStringArray(value.tags);
  const contentHash = asOptionalString(value.content_hash);

  if (
    resourceId === null ||
    creator === null ||
    price === null ||
    metadata === null ||
    listed === null ||
    tags === null ||
    contentHash === INVALID
  ) {
    return null;
  }

  return {
    type: "register",
    resourceId,
    creator,
    price,
    metadata,
    listed,
    tags,
    contentHash,
  };
}

function decodeSetPrice(topics: unknown[], value: unknown): SetPriceContractEvent | null {
  const topicId = topics.length > 1 ? asNonEmptyString(topics[1]) : null;

  if (typeof value === "bigint") {
    if (topicId === null) return null;
    return {
      type: "setprice",
      resourceId: topicId,
      oldPrice: null,
      newPrice: value,
      updater: null,
    };
  }

  if (!isRecord(value)) return null;
  const resourceId = resolveEntityId(value.id, topicId);
  const oldPrice = asBigInt(value.old_price);
  const newPrice = asBigInt(value.new_price);
  const updater = asAddress(value.updater);

  if (resourceId === null || oldPrice === null || newPrice === null || updater === null) {
    return null;
  }

  return {
    type: "setprice",
    resourceId,
    oldPrice,
    newPrice,
    updater,
  };
}

function decodeUpdateMetadata(
  topics: unknown[],
  value: unknown,
): UpdateMetadataContractEvent | null {
  if (!isRecord(value)) return null;
  const topicId = topics.length > 1 ? asNonEmptyString(topics[1]) : null;
  const resourceId = resolveEntityId(value.id, topicId);
  const oldMetadata = asString(value.old_metadata);
  const newMetadata = asNonEmptyString(value.new_metadata);

  if (resourceId === null || oldMetadata === null || newMetadata === null) {
    return null;
  }

  return {
    type: "updmeta",
    resourceId,
    oldMetadata,
    newMetadata,
  };
}

function decodeSetTags(topics: unknown[], value: unknown): SetTagsContractEvent | null {
  const resourceId = asNonEmptyString(topics[1]);
  if (resourceId === null || !Array.isArray(value) || value.length !== 2) {
    return null;
  }
  const prevTags = asStringArray(value[0]);
  const nextTags = asStringArray(value[1]);
  if (prevTags === null || nextTags === null) {
    return null;
  }

  return {
    type: "settags",
    resourceId,
    prevTags,
    nextTags,
  };
}

function decodeTransfer(topics: unknown[], value: unknown): TransferContractEvent | null {
  const resourceId = asNonEmptyString(topics[1]);
  if (resourceId === null) return null;

  if (typeof value === "string") {
    const newOwner = asAddress(value);
    if (newOwner === null) return null;
    return {
      type: "transfer",
      resourceId,
      previousOwner: null,
      newOwner,
    };
  }

  if (!Array.isArray(value) || value.length !== 2) return null;
  const previousOwner = asAddress(value[0]);
  const newOwner = asAddress(value[1]);
  if (previousOwner === null || newOwner === null) return null;

  return {
    type: "transfer",
    resourceId,
    previousOwner,
    newOwner,
  };
}

function decodeSetListed(topics: unknown[], value: unknown): SetListedContractEvent | null {
  const resourceId = asNonEmptyString(topics[1]);
  if (resourceId === null) return null;

  if (typeof value === "boolean") {
    return {
      type: "setlisted",
      resourceId,
      oldListed: null,
      newListed: value,
    };
  }

  if (!Array.isArray(value) || value.length !== 2) return null;
  const oldListed = asBoolean(value[0]);
  const newListed = asBoolean(value[1]);
  if (oldListed === null || newListed === null) return null;

  return {
    type: "setlisted",
    resourceId,
    oldListed,
    newListed,
  };
}

function decodeVerify(topics: unknown[], value: unknown): VerifyContractEvent | null {
  const resourceId = asNonEmptyString(topics[1]);
  if (resourceId === null || !Array.isArray(value) || (value.length !== 2 && value.length !== 3)) {
    return null;
  }

  const oldStatus = asEnumVariant(value[0], VERIFICATION_STATUSES);
  const newStatus = asEnumVariant(value[1], VERIFICATION_STATUSES);
  const attestationHash = value.length === 3 ? asOptionalString(value[2]) : null;

  if (oldStatus === null || newStatus === null || attestationHash === INVALID) {
    return null;
  }

  return {
    type: "verify",
    resourceId,
    oldStatus,
    newStatus,
    attestationHash,
  };
}

function decodeTombstone(topics: unknown[], value: unknown): TombstoneContractEvent | null {
  const topicId = topics.length > 1 ? asNonEmptyString(topics[1]) : null;

  if (value === undefined || value === null) {
    if (topicId === null) return null;
    return { type: "tombstone", resourceId: topicId, admin: null };
  }

  if (typeof value === "string") {
    if (topicId === null) return null;
    const admin = asAddress(value);
    if (admin === null) return null;
    return { type: "tombstone", resourceId: topicId, admin };
  }

  if (isRecord(value)) {
    const resourceId = value.id !== undefined ? resolveEntityId(value.id, topicId) : topicId;
    const admin = asOptionalAddress(value.admin);
    if (resourceId === null || admin === INVALID) return null;
    return { type: "tombstone", resourceId, admin };
  }

  return null;
}

function decodeDisputeReason(value: unknown): DisputeReasonName | string | null | typeof INVALID {
  if (value === undefined || value === null) return null;
  const known = asIndexedEnum(value, DISPUTE_REASONS);
  if (known !== null) return known;
  if (typeof value === "string" && value.length > 0) return value;
  return INVALID;
}

function decodeDispute(topics: unknown[], value: unknown): DisputeContractEvent | null {
  const topicId = topics.length > 1 ? asNonEmptyString(topics[1]) : null;

  if (value === undefined || value === null) {
    if (topicId === null) return null;
    return { type: "dispute", resourceId: topicId, actor: null, reason: null, action: null };
  }

  if (typeof value === "string") {
    if (topicId === null || value.length === 0) return null;
    const addr = asAddress(value);
    return {
      type: "dispute",
      resourceId: topicId,
      actor: addr,
      reason: addr === null ? value : null,
      action: null,
    };
  }

  if (Array.isArray(value)) {
    if (topicId === null || (value.length !== 2 && value.length !== 3)) return null;
    if (value.length === 2) {
      const actor = asOptionalAddress(value[0]);
      const reason = decodeDisputeReason(value[1]);
      if (actor === INVALID || reason === INVALID) return null;
      return { type: "dispute", resourceId: topicId, actor, reason, action: null };
    }
    const action = asNonEmptyString(value[0]);
    const actor = asOptionalAddress(value[1]);
    const reason = decodeDisputeReason(value[2]);
    if (action === null || actor === INVALID || reason === INVALID) return null;
    return { type: "dispute", resourceId: topicId, actor, reason, action };
  }

  if (isRecord(value)) {
    const resourceId = value.id !== undefined ? resolveEntityId(value.id, topicId) : topicId;
    const rawActor = value.actor ?? value.moderator ?? value.admin;
    const actor = asOptionalAddress(rawActor);
    const reason = decodeDisputeReason(value.reason);
    const action = asOptionalString(value.action);
    if (resourceId === null || actor === INVALID || reason === INVALID || action === INVALID) {
      return null;
    }
    return { type: "dispute", resourceId, actor, reason, action };
  }

  return null;
}

function decodePayment(topics: unknown[], value: unknown): PaymentContractEvent | null {
  if (!isRecord(value)) return null;
  const topicReceiptId = topics.length > 1 ? asNonEmptyString(topics[1]) : null;
  const receiptId = resolveEntityId(value.receipt_id, topicReceiptId);
  const resourceId = asNonEmptyString(value.resource_id);
  const payer = asAddress(value.payer);
  const amount = asBigInt(value.amount);
  const state = asEnumVariant(value.state, PAYMENT_STATES);
  const txHash = asNonEmptyString(value.tx_hash);
  const recordedAt = asU32(value.recorded_at);
  const ledger = asOptionalU32(value.ledger);

  if (
    receiptId === null ||
    resourceId === null ||
    payer === null ||
    amount === null ||
    state === null ||
    txHash === null ||
    recordedAt === null ||
    ledger === INVALID
  ) {
    return null;
  }

  return {
    type: "payment",
    receiptId,
    resourceId,
    payer,
    amount,
    state,
    txHash,
    recordedAt,
    ledger,
  };
}

function decodeRefund(topics: unknown[], value: unknown): RefundContractEvent | null {
  if (!isRecord(value)) return null;
  const topicRefundId = topics.length > 1 ? asNonEmptyString(topics[1]) : null;
  const refundId = resolveEntityId(value.refund_id, topicRefundId);
  const paymentReceiptId = asNonEmptyString(value.payment_receipt_id);
  const resourceId = asNonEmptyString(value.resource_id);
  const recipient = asAddress(value.recipient);
  const amount = asBigInt(value.amount);
  const txHash = asNonEmptyString(value.tx_hash);
  const initiatedBy = asAddress(value.initiated_by);
  const recordedAt = asU32(value.recorded_at);
  const adminOverride = asBoolean(value.admin_override);
  const remainingBalance = asBigInt(value.remaining_balance);
  const reasonHash = asOptionalString(value.reason_hash);

  if (
    refundId === null ||
    paymentReceiptId === null ||
    resourceId === null ||
    recipient === null ||
    amount === null ||
    txHash === null ||
    initiatedBy === null ||
    recordedAt === null ||
    adminOverride === null ||
    remainingBalance === null ||
    reasonHash === INVALID
  ) {
    return null;
  }

  return {
    type: "refund",
    refundId,
    paymentReceiptId,
    resourceId,
    recipient,
    amount,
    txHash,
    initiatedBy,
    recordedAt,
    adminOverride,
    remainingBalance,
    reasonHash,
  };
}

function decodeLease(topics: unknown[], value: unknown): LeaseContractEvent | null {
  if (!isRecord(value)) return null;
  const topicId = topics.length > 1 ? asNonEmptyString(topics[1]) : null;
  const resourceId = resolveEntityId(value.resource_id, topicId);
  const holder = asAddress(value.holder);
  const tier = asIndexedEnum(value.tier, LEASE_TIERS);
  const startLedger = asU32(value.start_ledger);
  const expiryLedger = asU32(value.expiry_ledger);
  const amount = asBigInt(value.amount);
  const txHash = asNonEmptyString(value.tx_hash);
  const state = asEnumVariant(value.state, LEASE_STATES);
  const recordedAt = asU32(value.recorded_at);

  if (
    resourceId === null ||
    holder === null ||
    tier === null ||
    startLedger === null ||
    expiryLedger === null ||
    amount === null ||
    txHash === null ||
    state === null ||
    recordedAt === null
  ) {
    return null;
  }

  return {
    type: "lease",
    resourceId,
    holder,
    tier,
    startLedger,
    expiryLedger,
    amount,
    txHash,
    state,
    recordedAt,
  };
}

/** Type guard for unknown/unrecognized contract events. */
export function isUnknownRegistryEvent(event: DecodedRegistryEvent): event is UnknownRegistryEvent {
  return event.type === "unknown";
}

/**
 * Decode a raw Soroban contract event's XDR topics and value into a strongly
 * typed {@link VaultRegistryEvent} discriminated union.
 *
 * Unknown topics, future contract event versions, or malformed XDR/payloads
 * never throw — they return a typed {@link UnknownRegistryEvent} instead.
 */
export function decodeContractEvent(
  topicsXdr: TopicsInput,
  valueXdr: ScValInput,
): DecodedRegistryEvent {
  let topics: unknown[];
  let rawValue: unknown;

  try {
    topics = decodeTopics(topicsXdr);
    rawValue = decodeScVal(valueXdr);
  } catch {
    return makeUnknown(null, [], null, "invalid_xdr");
  }

  const topic = topics.length > 0 ? asNonEmptyString(topics[0]) : null;
  if (topic === null) {
    return makeUnknown(null, topics, rawValue, "missing_topic");
  }

  let decoded: VaultRegistryEvent | null;
  switch (topic) {
    case "register":
      decoded = decodeRegister(topics, rawValue);
      break;
    case "setprice":
      decoded = decodeSetPrice(topics, rawValue);
      break;
    case "updmeta":
      decoded = decodeUpdateMetadata(topics, rawValue);
      break;
    case "settags":
      decoded = decodeSetTags(topics, rawValue);
      break;
    case "transfer":
      decoded = decodeTransfer(topics, rawValue);
      break;
    case "setlisted":
      decoded = decodeSetListed(topics, rawValue);
      break;
    case "verify":
      decoded = decodeVerify(topics, rawValue);
      break;
    case "tombstone":
      decoded = decodeTombstone(topics, rawValue);
      break;
    case "dispute":
      decoded = decodeDispute(topics, rawValue);
      break;
    case "payment":
      decoded = decodePayment(topics, rawValue);
      break;
    case "refund":
      decoded = decodeRefund(topics, rawValue);
      break;
    case "lease":
      decoded = decodeLease(topics, rawValue);
      break;
    default:
      return makeUnknown(topic, topics, rawValue, "unknown_topic");
  }

  if (decoded === null) {
    return makeUnknown(topic, topics, rawValue, "invalid_payload");
  }

  return decoded;
}
