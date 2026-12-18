import { describe, it, expect } from "vitest";
import { xdr } from "@stellar/stellar-sdk";
import { Errors } from "./generated/index.js";
import {
  CONTRACT_ERRORS,
  RegistryContractError,
  ContractNotFoundError,
  ContractAuthorizationError,
  ContractPausedError,
  ContractConflictError,
  ContractValidationError,
  ContractStateError,
  UnknownContractError,
  createContractError,
  parseContractError,
  isRegistryContractError,
} from "./index.js";

describe("Soroban typed contract error decoder (#441)", () => {
  it("maps every generated Errors variant (1..50) with exact code, name, and retryable flag", () => {
    const generatedEntries = Object.entries(Errors);
    expect(Object.keys(CONTRACT_ERRORS)).toHaveLength(generatedEntries.length);

    for (const [rawCode, variant] of generatedEntries) {
      const code = Number(rawCode);
      const descriptor = CONTRACT_ERRORS[code as keyof typeof CONTRACT_ERRORS];
      expect(descriptor, `missing descriptor for code #${code}`).toBeDefined();
      expect(descriptor.code).toBe(code);
      expect(descriptor.name).toBe((variant as { message: string }).message);
      expect(typeof descriptor.retryable).toBe("boolean");

      const decoded = parseContractError(`HostError: Error(Contract, #${code})`);
      expect(decoded).not.toBeNull();
      expect(isRegistryContractError(decoded)).toBe(true);
      expect(decoded!.code).toBe(code);
      expect(decoded!.errorName).toBe(descriptor.name);
      expect(decoded!.name).toBe(descriptor.name);
      expect(decoded!.retryable).toBe(code === 40);
    }
  });

  it("constructs rich RegistryContractError subclasses by category", () => {
    expect(createContractError(2)).toBeInstanceOf(ContractNotFoundError);
    expect(createContractError(6)).toBeInstanceOf(ContractAuthorizationError);
    expect(createContractError(40)).toBeInstanceOf(ContractPausedError);
    expect(createContractError(40).retryable).toBe(true);
    expect(createContractError(1)).toBeInstanceOf(ContractConflictError);
    expect(createContractError(3)).toBeInstanceOf(ContractValidationError);
    expect(createContractError(22)).toBeInstanceOf(ContractStateError);
    expect(createContractError(999)).toBeInstanceOf(UnknownContractError);
  });

  it("decodes raw HostError, simulation response, Result.err, and nested cause formats", () => {
    // Simulation string wrapped in Error
    const simErr = new Error(
      "HostError: Error(Contract, #2)\nEvent log (newest first):\n   0: [Diagnostic Event]",
    );
    const decodedSim = parseContractError(simErr);
    expect(decodedSim).toBeInstanceOf(ContractNotFoundError);
    expect(decodedSim?.code).toBe(2);
    expect(decodedSim?.errorName).toBe("NotFound");

    // RPC simulation response object
    const rpcSim = {
      id: "sim-1",
      error: "HostError: Error(Contract, #40)",
    };
    const decodedRpc = parseContractError(rpcSim);
    expect(decodedRpc).toBeInstanceOf(ContractPausedError);
    expect(decodedRpc?.retryable).toBe(true);

    // AssembledTransaction / nested simulationResponse
    const assembled = {
      simulationResponse: { error: "Error(Contract, #6)" },
    };
    expect(parseContractError(assembled)).toBeInstanceOf(ContractAuthorizationError);

    // @stellar/stellar-sdk/contract Result error object
    const sdkResult = {
      isErr: () => true,
      unwrapErr: () => ({ code: 1, message: "AlreadyRegistered" }),
    };
    const decodedResult = parseContractError(sdkResult);
    expect(decodedResult).toBeInstanceOf(ContractConflictError);
    expect(decodedResult?.code).toBe(1);

    // Nested cause chain
    const wrapped = new Error("Transaction failed", {
      cause: new Error("ContractError(#17)"),
    });
    const decodedCause = parseContractError(wrapped);
    expect(decodedCause).toBeInstanceOf(ContractValidationError);
    expect(decodedCause?.code).toBe(17);

    // Idempotent when already decoded
    expect(parseContractError(decodedCause)).toBe(decodedCause);
  });

  it("decodes XDR ScError instances, ScVal errors, and base64 XDR strings", () => {
    // Direct xdr.ScError instance
    const scErr = xdr.ScError.sceContract(47);
    const decodedInstance = parseContractError(scErr);
    expect(decodedInstance).toBeInstanceOf(ContractValidationError);
    expect(decodedInstance?.code).toBe(47);
    expect(decodedInstance?.errorName).toBe("PaymentAmountMismatch");

    // Base64-encoded xdr.ScError
    const scErrB64 = scErr.toXDR("base64");
    const decodedB64 = parseContractError({ errorResultXdr: scErrB64 });
    expect(decodedB64).toBeInstanceOf(ContractValidationError);
    expect(decodedB64?.code).toBe(47);

    // xdr.ScVal wrapping scvError -> sceContract
    const scValErr = xdr.ScVal.scvError(xdr.ScError.sceContract(40));
    const decodedScVal = parseContractError(scValErr);
    expect(decodedScVal).toBeInstanceOf(ContractPausedError);
    expect(decodedScVal?.code).toBe(40);
    expect(decodedScVal?.retryable).toBe(true);

    // Base64-encoded ScVal error
    const decodedScValB64 = parseContractError({ scErrorXdr: scValErr.toXDR("base64") });
    expect(decodedScValB64?.code).toBe(40);
  });

  it("handles unknown contract error codes via UnknownContractError fallback", () => {
    const decoded = parseContractError("HostError: Error(Contract, #999)");
    expect(decoded).toBeInstanceOf(RegistryContractError);
    expect(decoded).toBeInstanceOf(UnknownContractError);
    expect(isRegistryContractError(decoded)).toBe(true);
    expect(decoded?.code).toBe(999);
    expect(decoded?.errorName).toBe("Unknown");
    expect(decoded?.category).toBe("unknown");
    expect(decoded?.retryable).toBe(false);
  });

  it("returns null for non-contract network, RPC, HTTP, and Soroban host errors", () => {
    expect(parseContractError(null)).toBeNull();
    expect(parseContractError(undefined)).toBeNull();
    expect(parseContractError(500)).toBeNull();
    expect(parseContractError({})).toBeNull();
    expect(parseContractError(new Error("fetch failed: ECONNREFUSED"))).toBeNull();
    expect(parseContractError(new TypeError("NetworkError when attempting to fetch"))).toBeNull();
    expect(parseContractError({ code: -32603, message: "Internal JSON-RPC error" })).toBeNull();
    expect(
      parseContractError({ status: 503, code: 503, message: "Service Unavailable" }),
    ).toBeNull();
    expect(parseContractError("HostError: Error(Auth, InvalidAction)")).toBeNull();
    expect(parseContractError("HostError: Error(Budget, ExceededLimit)")).toBeNull();
    expect(parseContractError("HostError: Error(WasmVm, InvalidAction)")).toBeNull();
    expect(parseContractError(xdr.ScError.sceAuth(xdr.ScErrorCode.scecInvalidAction()))).toBeNull();
    expect(isRegistryContractError(new Error("plain error"))).toBe(false);
  });
});
