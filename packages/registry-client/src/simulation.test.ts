import { describe, it, expect, vi } from "vitest";
import { Address, Keypair, SorobanDataBuilder, xdr } from "@stellar/stellar-sdk";
import type { AssembledTransaction } from "@stellar/stellar-sdk/contract";
import { simulateAndEstimate } from "./simulation.js";

const INVOKER = Keypair.random().publicKey();
const COSIGNER = Keypair.random().publicKey();
const CONTRACT_ID = "CDQKUIADLO5S5WEHEUTTXX2M45WAHVRU2PBEBD6ZGDKMOP5A72FJ3OD4";

function makeAddressAuthEntry(signer: string): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: Address.fromString(signer).toScAddress(),
        nonce: xdr.Int64.fromString("1"),
        signatureExpirationLedger: 100,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: Address.fromString(CONTRACT_ID).toScAddress(),
          functionName: "register",
          args: [],
        }),
      ),
      subInvocations: [],
    }),
  });
}

function makeSourceAuthEntry(): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: Address.fromString(CONTRACT_ID).toScAddress(),
          functionName: "register",
          args: [],
        }),
      ),
      subInvocations: [],
    }),
  });
}

function makeLedgerKey(tag: string): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(CONTRACT_ID).toScAddress(),
      key: xdr.ScVal.scvSymbol(tag),
      durability: xdr.ContractDataDurability.persistent(),
    }),
  );
}

describe("simulateAndEstimate", () => {
  it("summarizes a successful read-only simulation with zero required signers", async () => {
    const txData = new SorobanDataBuilder().setReadOnly([makeLedgerKey("count")]).setReadWrite([]);

    const mockTx = {
      options: { publicKey: INVOKER, fee: "100" },
      built: { fee: "1234", source: INVOKER },
      simulation: {
        id: "1",
        latestLedger: 500,
        events: [],
        _parsed: true,
        minResourceFee: "1134",
        transactionData: txData,
        result: { auth: [], retval: xdr.ScVal.scvU32(42) },
      },
      simulate: vi.fn().mockResolvedValue(undefined),
      get result() {
        return 42;
      },
    } as unknown as AssembledTransaction<number>;

    const summary = await simulateAndEstimate(mockTx);

    expect(mockTx.simulate).toHaveBeenCalledWith({ restore: false });
    expect(summary).toEqual({
      ok: true,
      result: 42,
      minResourceFeeStroops: 1134n,
      totalEstimatedFeeStroops: 1234n,
      requiredSigners: [],
      authEntryCount: 0,
      restoreNeeded: false,
      footprint: { readOnlyCount: 1, readWriteCount: 0 },
    });
  });

  it("includes invoker and non-invoker signers on a multi-auth write simulation", async () => {
    const txData = new SorobanDataBuilder()
      .setReadOnly([makeLedgerKey("cfg")])
      .setReadWrite([makeLedgerKey("res1"), makeLedgerKey("res2")]);

    const auth = [makeSourceAuthEntry(), makeAddressAuthEntry(COSIGNER)];

    const mockTx = {
      options: { publicKey: INVOKER },
      built: {
        fee: "50100",
        operations: [{ auth }],
      },
      needsNonInvokerSigningBy: vi.fn().mockReturnValue([COSIGNER]),
      simulation: {
        id: "2",
        latestLedger: 501,
        events: [],
        _parsed: true,
        minResourceFee: "50000",
        transactionData: txData,
        result: { auth, retval: xdr.ScVal.scvVoid() },
      },
      simulate: vi.fn().mockResolvedValue(undefined),
      get result() {
        return undefined;
      },
    } as unknown as AssembledTransaction<void>;

    const summary = await simulateAndEstimate(mockTx);

    expect(summary.ok).toBe(true);
    expect(summary.minResourceFeeStroops).toBe(50_000n);
    expect(summary.totalEstimatedFeeStroops).toBe(50_100n);
    expect(summary.authEntryCount).toBe(2);
    expect(summary.requiredSigners).toEqual([INVOKER, COSIGNER]);
    expect(summary.restoreNeeded).toBe(false);
    expect(summary.footprint).toEqual({ readOnlyCount: 1, readWriteCount: 2 });
  });

  it("computes total fee from base + resource fee when built tx is absent or pre-assembly", async () => {
    const txData = {
      getFootprint: () => ({
        readOnly: () => [],
        readWrite: () => [makeLedgerKey("rw")],
      }),
    };

    const mockTx = {
      options: { publicKey: INVOKER, fee: "250" },
      built: {
        fee: "250",
        operations: [{ auth: [makeAddressAuthEntry(COSIGNER)] }],
      },
      needsNonInvokerSigningBy: () => {
        throw new Error("not assembled");
      },
      simulation: {
        id: "3",
        latestLedger: 502,
        events: [],
        _parsed: true,
        minResourceFee: "20000",
        transactionData: txData,
      },
      simulate: vi.fn().mockResolvedValue(undefined),
      get result() {
        return "ok";
      },
    } as unknown as AssembledTransaction<string>;

    const summary = await simulateAndEstimate(mockTx, { skipSimulate: true });

    expect(mockTx.simulate).not.toHaveBeenCalled();
    expect(summary.ok).toBe(true);
    expect(summary.result).toBe("ok");
    expect(summary.minResourceFeeStroops).toBe(20_000n);
    expect(summary.totalEstimatedFeeStroops).toBe(20_250n);
    expect(summary.authEntryCount).toBe(1);
    expect(summary.requiredSigners).toEqual([INVOKER, COSIGNER]);
    expect(summary.footprint).toEqual({ readOnlyCount: 0, readWriteCount: 1 });
  });

  it("surfaces restorePreamble responses cleanly with restoreNeeded: true and restore cost", async () => {
    const restoreData = new SorobanDataBuilder().setReadWrite([makeLedgerKey("archived")]);
    const txData = new SorobanDataBuilder().setReadWrite([makeLedgerKey("archived")]);

    const mockTx = {
      options: { publicKey: INVOKER },
      built: { fee: "30100", source: INVOKER },
      simulation: {
        id: "4",
        latestLedger: 503,
        events: [],
        _parsed: true,
        minResourceFee: "30000",
        transactionData: txData,
        result: { auth: [makeSourceAuthEntry()], retval: xdr.ScVal.scvVoid() },
        restorePreamble: {
          minResourceFee: "15000",
          transactionData: restoreData,
        },
      },
      simulate: vi.fn().mockResolvedValue(undefined),
      // Accessing tx.result on a restore response throws ExpiredStateError in the SDK
      get result(): never {
        throw new Error("ExpiredStateError: must restore first");
      },
    } as unknown as AssembledTransaction<void>;

    const summary = await simulateAndEstimate(mockTx);

    expect(summary).toEqual({
      ok: false,
      result: undefined,
      minResourceFeeStroops: 30_000n,
      totalEstimatedFeeStroops: 45_100n,
      requiredSigners: [INVOKER],
      authEntryCount: 1,
      restoreNeeded: true,
      restoreFeeStroops: 15_000n,
      footprint: { readOnlyCount: 0, readWriteCount: 1 },
      error: "Contract state restoration required before invocation (restore fee: 15000 stroops).",
    });
  });

  it("handles RPC simulation error responses cleanly", async () => {
    const mockTx = {
      options: { publicKey: INVOKER },
      simulation: {
        id: "5",
        latestLedger: 504,
        events: [],
        _parsed: true,
        error: "HostError: Error(Contract, #6) Unauthorized",
      },
      simulate: vi.fn().mockResolvedValue(undefined),
    } as unknown as AssembledTransaction<void>;

    const summary = await simulateAndEstimate(mockTx);

    expect(summary).toEqual({
      ok: false,
      result: undefined,
      minResourceFeeStroops: 0n,
      totalEstimatedFeeStroops: 0n,
      requiredSigners: [],
      authEntryCount: 0,
      restoreNeeded: false,
      error: "HostError: Error(Contract, #6) Unauthorized",
    });
  });

  it("handles Rust Result::Err contract reverts and result-decoding exceptions", async () => {
    const errResultTx = {
      options: { publicKey: INVOKER },
      simulation: {
        id: "6",
        latestLedger: 505,
        events: [],
        _parsed: true,
        minResourceFee: "8000",
        transactionData: new SorobanDataBuilder().setReadOnly([]).setReadWrite([]),
        result: { auth: [], retval: xdr.ScVal.scvVoid() },
      },
      simulate: vi.fn().mockResolvedValue(undefined),
      result: {
        isErr: () => true,
        unwrapErr: () => ({ message: "InvalidPrice" }),
      },
    } as unknown as AssembledTransaction<unknown>;

    const errSummary = await simulateAndEstimate(errResultTx);
    expect(errSummary.ok).toBe(false);
    expect(errSummary.result).toBeUndefined();
    expect(errSummary.minResourceFeeStroops).toBe(8_000n);
    expect(errSummary.totalEstimatedFeeStroops).toBe(8_100n);
    expect(errSummary.error).toBe("Contract error: InvalidPrice");

    const unnamedErrTx = {
      ...errResultTx,
      result: {
        isErr: () => true,
        unwrapErr: () => undefined,
      },
    } as unknown as AssembledTransaction<unknown>;
    const unnamedSummary = await simulateAndEstimate(unnamedErrTx);
    expect(unnamedSummary.ok).toBe(false);
    expect(unnamedSummary.error).toBe("Contract execution returned an error.");

    const throwingResultTx = {
      options: {},
      simulation: {
        id: "7",
        latestLedger: 506,
        events: [],
        _parsed: true,
        minResourceFee: "bad-number",
        transactionData: {},
        result: { auth: [], retval: xdr.ScVal.scvVoid() },
      },
      simulate: vi.fn().mockResolvedValue(undefined),
      get result(): never {
        throw new Error("XDR decode failure");
      },
    } as unknown as AssembledTransaction<unknown>;
    const throwSummary = await simulateAndEstimate(throwingResultTx);
    expect(throwSummary.ok).toBe(false);
    expect(throwSummary.minResourceFeeStroops).toBe(0n);
    expect(throwSummary.footprint).toBeUndefined();
    expect(throwSummary.error).toBe("XDR decode failure");
  });

  it("handles simulate() rejections and missing simulation payloads", async () => {
    const rejectTx = {
      options: {},
      simulate: vi.fn().mockRejectedValue(new Error("RPC timeout")),
    } as unknown as AssembledTransaction<void>;

    const rejectSummary = await simulateAndEstimate(rejectTx);
    expect(rejectSummary.ok).toBe(false);
    expect(rejectSummary.error).toBe("RPC timeout");

    const nonErrorRejectTx = {
      options: {},
      simulate: vi.fn().mockRejectedValue("network down"),
    } as unknown as AssembledTransaction<void>;

    const nonErrorSummary = await simulateAndEstimate(nonErrorRejectTx);
    expect(nonErrorSummary.ok).toBe(false);
    expect(nonErrorSummary.error).toBe("network down");

    const emptySimTx = {
      options: {},
      simulation: undefined,
      simulate: vi.fn().mockResolvedValue(undefined),
    } as unknown as AssembledTransaction<void>;

    const emptySummary = await simulateAndEstimate(emptySimTx);
    expect(emptySummary.ok).toBe(false);
    expect(emptySummary.error).toBe("Transaction simulation produced no response.");
  });

  it("handles bigint fees, missing error string on simulation error, and non-throwing result values", async () => {
    const bigintFeeTx = {
      options: { fee: 200n as unknown as string },
      simulation: {
        id: "8",
        latestLedger: 507,
        events: [],
        _parsed: true,
        minResourceFee: -5n as unknown as string,
        transactionData: {
          getFootprint: () => ({}),
        },
        result: {
          auth: [null as unknown as xdr.SorobanAuthorizationEntry],
          retval: xdr.ScVal.scvVoid(),
        },
      },
      simulate: vi.fn().mockResolvedValue(undefined),
      result: { ok: true },
    } as unknown as AssembledTransaction<{ ok: boolean }>;

    const okSummary = await simulateAndEstimate(bigintFeeTx);
    expect(okSummary.ok).toBe(true);
    expect(okSummary.minResourceFeeStroops).toBe(0n);
    expect(okSummary.totalEstimatedFeeStroops).toBe(200n);
    expect(okSummary.footprint).toEqual({ readOnlyCount: 0, readWriteCount: 0 });

    const emptyErrSim = {
      options: {},
      simulation: {
        id: "9",
        latestLedger: 508,
        events: [],
        _parsed: true,
        error: "",
      },
      simulate: vi.fn().mockResolvedValue(undefined),
    } as unknown as AssembledTransaction<void>;

    const emptyErrSummary = await simulateAndEstimate(emptyErrSim);
    expect(emptyErrSummary.ok).toBe(false);
    expect(emptyErrSummary.error).toBe("Transaction simulation failed.");
  });
});
