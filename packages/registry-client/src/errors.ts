/**
 * Typed Soroban contract error decoder for `@mindvault/registry-client` (#441).
 *
 * Maps numeric `vault-registry` contract errors from Soroban RPC simulation
 * failures, transaction results, `HostError` strings, and XDR `ScError` /
 * `ScVal` / `DiagnosticEvent` payloads into typed `RegistryContractError`
 * subclasses with deterministic `code`, `errorName`, `category`, and `retryable`
 * metadata.
 */

import { xdr } from "@stellar/stellar-sdk";
import type { Errors } from "./generated/index.js";

export type ContractErrorCode = keyof typeof Errors;
export type ContractErrorName = (typeof Errors)[ContractErrorCode]["message"];

export type ContractErrorCategory =
  "not_found" | "authorization" | "paused" | "conflict" | "validation" | "state" | "unknown";

export interface ContractErrorDescriptor {
  readonly code: ContractErrorCode;
  readonly name: ContractErrorName;
  readonly category: Exclude<ContractErrorCategory, "unknown">;
  readonly retryable: boolean;
  readonly description: string;
}

/**
 * Exhaustive metadata table covering every generated `Errors` variant (1..50).
 */
export const CONTRACT_ERRORS: Readonly<Record<ContractErrorCode, ContractErrorDescriptor>> = {
  1: {
    code: 1,
    name: "AlreadyRegistered",
    category: "conflict",
    retryable: false,
    description: "A resource with this ID is already registered on-chain.",
  },
  2: {
    code: 2,
    name: "NotFound",
    category: "not_found",
    retryable: false,
    description: "The requested registry record was not found.",
  },
  3: {
    code: 3,
    name: "InvalidPrice",
    category: "validation",
    retryable: false,
    description: "Price must be positive and compatible with active fee and royalty rules.",
  },
  4: {
    code: 4,
    name: "MetadataTooLong",
    category: "validation",
    retryable: false,
    description: "Metadata pointer exceeds the maximum allowed length.",
  },
  5: {
    code: 5,
    name: "InvalidTag",
    category: "validation",
    retryable: false,
    description: "One or more resource tags are invalid or exceed tag limits.",
  },
  6: {
    code: 6,
    name: "Unauthorized",
    category: "authorization",
    retryable: false,
    description: "Caller is not authorized to perform this contract operation.",
  },
  7: {
    code: 7,
    name: "PendingAdminNotSet",
    category: "not_found",
    retryable: false,
    description: "No pending admin nomination exists.",
  },
  8: {
    code: 8,
    name: "PendingAdminAlreadySet",
    category: "conflict",
    retryable: false,
    description: "A pending admin nomination is already active.",
  },
  9: {
    code: 9,
    name: "SameAdmin",
    category: "conflict",
    retryable: false,
    description: "Nominated admin address is already the active admin.",
  },
  10: {
    code: 10,
    name: "TermsHashTooLong",
    category: "validation",
    retryable: false,
    description: "Terms hash exceeds the maximum allowed length.",
  },
  11: {
    code: 11,
    name: "InvalidResourceId",
    category: "validation",
    retryable: false,
    description: "Resource ID format or length is invalid.",
  },
  12: {
    code: 12,
    name: "InvalidMetadataPointer",
    category: "validation",
    retryable: false,
    description: "Metadata pointer format is not accepted by the registry.",
  },
  13: {
    code: 13,
    name: "EmptyMetadata",
    category: "validation",
    retryable: false,
    description: "Metadata pointer cannot be empty.",
  },
  14: {
    code: 14,
    name: "AlreadyOwner",
    category: "conflict",
    retryable: false,
    description: "Target address is already the owner of this resource.",
  },
  15: {
    code: 15,
    name: "NoPendingTransfer",
    category: "not_found",
    retryable: false,
    description: "No pending ownership transfer exists for this resource.",
  },
  16: {
    code: 16,
    name: "ReservedId",
    category: "conflict",
    retryable: false,
    description: "Resource ID is reserved and cannot be registered.",
  },
  17: {
    code: 17,
    name: "PriceExceedsMax",
    category: "validation",
    retryable: false,
    description: "Resource price exceeds the contract maximum.",
  },
  18: {
    code: 18,
    name: "AdminNotSet",
    category: "not_found",
    retryable: false,
    description: "Contract admin has not been initialized.",
  },
  19: {
    code: 19,
    name: "NotVerifier",
    category: "authorization",
    retryable: false,
    description: "Caller does not hold the verifier role.",
  },
  20: {
    code: 20,
    name: "InvalidVerificationTransition",
    category: "state",
    retryable: false,
    description: "Requested verification status transition is not permitted.",
  },
  21: {
    code: 21,
    name: "AlreadyFrozen",
    category: "conflict",
    retryable: false,
    description: "Resource metadata is already permanently frozen.",
  },
  22: {
    code: 22,
    name: "MetadataFrozen",
    category: "state",
    retryable: false,
    description: "Metadata cannot be updated because it is permanently frozen.",
  },
  23: {
    code: 23,
    name: "DuplicateInRepair",
    category: "conflict",
    retryable: false,
    description: "Duplicate resource ID encountered in index repair input.",
  },
  24: {
    code: 24,
    name: "InvalidTxHash",
    category: "validation",
    retryable: false,
    description: "Transaction hash is empty or exceeds the maximum allowed length.",
  },
  25: {
    code: 25,
    name: "InvalidPaymentAmount",
    category: "validation",
    retryable: false,
    description: "Payment amount must be strictly positive.",
  },
  26: {
    code: 26,
    name: "NotModerator",
    category: "authorization",
    retryable: false,
    description: "Caller does not hold the moderator role.",
  },
  27: {
    code: 27,
    name: "AlreadyFlagged",
    category: "conflict",
    retryable: false,
    description: "Resource already has an active dispute flag.",
  },
  28: {
    code: 28,
    name: "NotFlagged",
    category: "state",
    retryable: false,
    description: "Resource does not have an active dispute flag.",
  },
  29: {
    code: 29,
    name: "InvalidLifecycleTransition",
    category: "state",
    retryable: false,
    description: "Requested resource lifecycle state transition is not permitted.",
  },
  30: {
    code: 30,
    name: "ResourceNotMutable",
    category: "state",
    retryable: false,
    description: "Resource is in a terminal or locked state and cannot be mutated.",
  },
  31: {
    code: 31,
    name: "NetworkAlreadyInitialized",
    category: "conflict",
    retryable: false,
    description: "Contract network ID guard has already been initialized.",
  },
  32: {
    code: 32,
    name: "NetworkIdMismatch",
    category: "validation",
    retryable: false,
    description: "Ledger network ID does not match the initialized contract network.",
  },
  33: {
    code: 33,
    name: "NetworkNotInitialized",
    category: "not_found",
    retryable: false,
    description: "Contract network ID guard has not been initialized.",
  },
  34: {
    code: 34,
    name: "FeeBpsTooHigh",
    category: "validation",
    retryable: false,
    description: "Fee or fee-destination basis points exceed the configured ceiling.",
  },
  35: {
    code: 35,
    name: "TotalFeeTooHigh",
    category: "validation",
    retryable: false,
    description: "Combined platform fee and royalty basis points exceed the allowed total.",
  },
  36: {
    code: 36,
    name: "CountOverflow",
    category: "validation",
    retryable: false,
    description: "Global resource counter would overflow u32.",
  },
  37: {
    code: 37,
    name: "BatchTooLarge",
    category: "validation",
    retryable: false,
    description: "Batch operation exceeded the maximum number of items.",
  },
  38: {
    code: 38,
    name: "DuplicateReceipt",
    category: "conflict",
    retryable: false,
    description: "A purchase receipt already exists for this resource and buyer.",
  },
  39: {
    code: 39,
    name: "FlagReasonHashTooLong",
    category: "validation",
    retryable: false,
    description: "Dispute flag reason hash exceeds the maximum allowed length.",
  },
  40: {
    code: 40,
    name: "ContractPaused",
    category: "paused",
    retryable: true,
    description: "Registry is temporarily paused; retry once the pause is lifted or expires.",
  },
  41: {
    code: 41,
    name: "NotSettler",
    category: "authorization",
    retryable: false,
    description: "Caller does not hold the settler role.",
  },
  42: {
    code: 42,
    name: "ReceiptAlreadyExists",
    category: "conflict",
    retryable: false,
    description: "A payment receipt already exists for the supplied receipt ID.",
  },
  43: {
    code: 43,
    name: "InvalidPaymentTransition",
    category: "state",
    retryable: false,
    description: "Requested payment receipt state transition is not permitted.",
  },
  44: {
    code: 44,
    name: "InvalidReceiptId",
    category: "validation",
    retryable: false,
    description: "Receipt ID is empty or exceeds the maximum allowed length.",
  },
  45: {
    code: 45,
    name: "ContentHashTooLong",
    category: "validation",
    retryable: false,
    description: "Content hash exceeds the maximum allowed length.",
  },
  46: {
    code: 46,
    name: "AttestationHashTooLong",
    category: "validation",
    retryable: false,
    description: "Attestation hash exceeds the maximum allowed length.",
  },
  47: {
    code: 47,
    name: "PaymentAmountMismatch",
    category: "validation",
    retryable: false,
    description: "Payment amount does not match the resource's listed price.",
  },
  48: {
    code: 48,
    name: "DuplicateTxHash",
    category: "conflict",
    retryable: false,
    description: "A payment receipt is already anchored for this settlement transaction hash.",
  },
  49: {
    code: 49,
    name: "FeeConfigNotSet",
    category: "not_found",
    retryable: false,
    description: "Fee configuration must be initialized before setting fee recipients.",
  },
  50: {
    code: 50,
    name: "AdminNominationExpired",
    category: "state",
    retryable: false,
    description: "Pending admin nomination is missing, expired, or not yet eligible.",
  },
};

export interface RegistryContractErrorOptions {
  code: number;
  errorName: ContractErrorName | "Unknown";
  category: ContractErrorCategory;
  retryable: boolean;
  message?: string;
  rawError?: unknown;
}

/**
 * Base class for all decoded Soroban `vault-registry` contract errors.
 */
export class RegistryContractError extends Error {
  readonly code: number;
  readonly errorName: ContractErrorName | "Unknown";
  readonly category: ContractErrorCategory;
  readonly retryable: boolean;
  readonly rawError?: unknown;

  constructor(options: RegistryContractErrorOptions) {
    const defaultMessage = `VaultRegistry contract error #${options.code} (${options.errorName})`;
    super(
      options.message ?? defaultMessage,
      options.rawError !== undefined ? { cause: options.rawError } : undefined,
    );
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = options.errorName === "Unknown" ? "UnknownContractError" : options.errorName;
    this.code = options.code;
    this.errorName = options.errorName;
    this.category = options.category;
    this.retryable = options.retryable;
    this.rawError = options.rawError;
  }
}

export class ContractNotFoundError extends RegistryContractError {}
export class ContractAuthorizationError extends RegistryContractError {}
export class ContractPausedError extends RegistryContractError {}
export class ContractConflictError extends RegistryContractError {}
export class ContractValidationError extends RegistryContractError {}
export class ContractStateError extends RegistryContractError {}
export class UnknownContractError extends RegistryContractError {}

/**
 * Type guard checking whether an unknown value is a `RegistryContractError`
 * (or any of its typed subclasses).
 */
export function isRegistryContractError(err: unknown): err is RegistryContractError {
  return err instanceof RegistryContractError;
}

/**
 * Construct the appropriate `RegistryContractError` subclass for a numeric
 * Soroban contract error code. Unknown codes return `UnknownContractError`.
 */
export function createContractError(
  code: number,
  options?: { message?: string; rawError?: unknown },
): RegistryContractError {
  const descriptor = (CONTRACT_ERRORS as Record<number, ContractErrorDescriptor | undefined>)[code];
  if (!descriptor) {
    return new UnknownContractError({
      code,
      errorName: "Unknown",
      category: "unknown",
      retryable: false,
      message: options?.message ?? `Unknown VaultRegistry contract error #${code}`,
      rawError: options?.rawError,
    });
  }

  const base: RegistryContractErrorOptions = {
    code: descriptor.code,
    errorName: descriptor.name,
    category: descriptor.category,
    retryable: descriptor.retryable,
    message:
      options?.message ??
      `VaultRegistry contract error #${descriptor.code} (${descriptor.name}): ${descriptor.description}`,
    rawError: options?.rawError,
  };

  switch (descriptor.category) {
    case "not_found":
      return new ContractNotFoundError(base);
    case "authorization":
      return new ContractAuthorizationError(base);
    case "paused":
      return new ContractPausedError(base);
    case "conflict":
      return new ContractConflictError(base);
    case "validation":
      return new ContractValidationError(base);
    case "state":
      return new ContractStateError(base);
  }
}

const CONTRACT_ERROR_PATTERNS: readonly RegExp[] = [
  /Error\(\s*Contract\s*,\s*#(\d+)\s*\)/i,
  /\bContract(?:Error)?\(\s*#?(\d+)\s*\)/i,
  /\bsce?Contract\(\s*#?(\d+)\s*\)/i,
  /\bcontract\s+error\s*#?(\d+)\b/i,
];

function extractCodeFromString(text: string): number | null {
  for (const pattern of CONTRACT_ERROR_PATTERNS) {
    const match = pattern.exec(text);
    if (match?.[1]) {
      const code = Number(match[1]);
      if (Number.isInteger(code) && code >= 0) {
        return code;
      }
    }
  }
  return null;
}

function extractCodeFromScErrorObject(value: unknown): number | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as {
    switch?: () => { name?: string };
    contractCode?: () => number;
    error?: () => unknown;
  };

  if (typeof candidate.switch === "function") {
    try {
      const sw = candidate.switch();
      if (sw?.name === "sceContract" && typeof candidate.contractCode === "function") {
        const code = Number(candidate.contractCode());
        if (Number.isInteger(code) && code >= 0) {
          return code;
        }
      }
      if (sw?.name === "scvError" && typeof candidate.error === "function") {
        return extractCodeFromScErrorObject(candidate.error());
      }
    } catch {
      // Not an ScError/ScVal union
    }
  }

  return null;
}

function extractCodeFromXdrBase64(b64: string): number | null {
  const trimmed = b64.trim();
  if (trimmed.length < 4 || !/^[A-Za-z0-9+/=]+$/.test(trimmed)) {
    return null;
  }

  // 1. Direct xdr.ScError
  try {
    const scErr = xdr.ScError.fromXDR(trimmed, "base64");
    const code = extractCodeFromScErrorObject(scErr);
    if (code !== null) return code;
  } catch {
    // Try next XDR type
  }

  // 2. Direct xdr.ScVal (scvError -> ScError)
  try {
    const scVal = xdr.ScVal.fromXDR(trimmed, "base64");
    const code = extractCodeFromScErrorObject(scVal);
    if (code !== null) return code;
  } catch {
    // Try next XDR type
  }

  // 3. DiagnosticEvent carrying an ScVal error in topics or data
  try {
    const diagEvent = xdr.DiagnosticEvent.fromXDR(trimmed, "base64");
    const code = extractCodeFromDiagnosticEvent(diagEvent);
    if (code !== null) return code;
  } catch {
    // Not a DiagnosticEvent
  }

  return null;
}

function extractCodeFromDiagnosticEvent(diagEvent: unknown): number | null {
  if (!diagEvent || typeof diagEvent !== "object") return null;
  try {
    const event = (diagEvent as { event?: () => any }).event?.();
    const v0 = event?.body?.()?.v0?.();
    if (!v0) return null;

    const dataCode = extractCodeFromScErrorObject(v0.data?.());
    if (dataCode !== null) return dataCode;

    const topics = v0.topics?.();
    if (Array.isArray(topics)) {
      for (const topic of topics) {
        const topicCode = extractCodeFromScErrorObject(topic);
        if (topicCode !== null) return topicCode;
      }
    }
  } catch {
    return null;
  }
  return null;
}

function extractContractErrorCode(
  value: unknown,
  visited: WeakSet<object>,
  depth: number,
): number | null {
  if (value === null || value === undefined || depth > 6) {
    return null;
  }

  if (typeof value === "string") {
    return extractCodeFromString(value) ?? extractCodeFromXdrBase64(value);
  }

  if (typeof value !== "object") {
    return null;
  }

  if (visited.has(value)) {
    return null;
  }
  visited.add(value);

  // Direct XDR ScError / ScVal / DiagnosticEvent objects
  const scErrorCode = extractCodeFromScErrorObject(value);
  if (scErrorCode !== null) return scErrorCode;

  const diagCode = extractCodeFromDiagnosticEvent(value);
  if (diagCode !== null) return diagCode;

  const record = value as Record<string, unknown>;

  // @stellar/stellar-sdk/contract Result.err() objects
  if (typeof record.isErr === "function" && typeof record.unwrapErr === "function") {
    try {
      if ((record.isErr as () => boolean)()) {
        const unwrapped = (record.unwrapErr as () => unknown)();
        if (
          unwrapped &&
          typeof unwrapped === "object" &&
          typeof (unwrapped as { code?: unknown }).code === "number"
        ) {
          const code = (unwrapped as { code: number }).code;
          if (Number.isInteger(code) && code >= 0) {
            return code;
          }
        }
        const nested = extractContractErrorCode(unwrapped, visited, depth + 1);
        if (nested !== null) return nested;
      }
    } catch {
      // Ignore malformed Result mock
    }
  }

  // Explicit Soroban contract error structs (avoid matching generic HTTP/Node error codes)
  if (
    typeof record.type === "string" &&
    record.type.toLowerCase() === "contract" &&
    typeof record.code === "number" &&
    Number.isInteger(record.code) &&
    record.code >= 0
  ) {
    return record.code;
  }

  if (
    typeof record.contractError === "number" &&
    Number.isInteger(record.contractError) &&
    record.contractError >= 0
  ) {
    return record.contractError;
  }

  // Known string / nested XDR / RPC error fields
  const fieldsToInspect = [
    "scError",
    "scErrorXdr",
    "error",
    "message",
    "detail",
    "errorResult",
    "errorResultXdr",
    "error_result_xdr",
    "resultXdr",
    "result_xdr",
    "resultMetaXdr",
    "simulationResponse",
    "simulation",
    "sendTransactionResponse",
    "getTransactionResponse",
    "result",
    "cause",
  ];

  for (const key of fieldsToInspect) {
    if (key in record && record[key] !== undefined) {
      const found = extractContractErrorCode(record[key], visited, depth + 1);
      if (found !== null) return found;
    }
  }

  // Diagnostic events arrays on simulation/transaction responses
  for (const arrayKey of ["diagnosticEvents", "events"]) {
    const arr = record[arrayKey];
    if (Array.isArray(arr)) {
      for (const item of arr) {
        const found = extractContractErrorCode(item, visited, depth + 1);
        if (found !== null) return found;
      }
    }
  }

  return null;
}

/**
 * Decode a Soroban contract error from an unknown thrown value, RPC simulation
 * failure, transaction result, `HostError` string, or XDR `ScError`.
 *
 * Returns `null` for non-contract errors (network timeouts, JSON-RPC errors,
 * HTTP 5xx, host `Auth`/`WasmVm`/`Budget` errors, etc.) so callers never
 * misclassify transport or infrastructure failures as contract errors.
 */
export function parseContractError(err: unknown): RegistryContractError | null {
  if (isRegistryContractError(err)) {
    return err;
  }

  const code = extractContractErrorCode(err, new WeakSet<object>(), 0);
  if (code === null) {
    return null;
  }

  return createContractError(code, { rawError: err });
}
