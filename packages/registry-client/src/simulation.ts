/**
 * Soroban transaction simulation preflight and fee/footprint estimation helper.
 *
 * Wraps `AssembledTransaction.simulate()` so `web/` and `mcp/` receive a clean,
 * normalized summary of fees (in stroops), required signers, authorization
 * entries, storage footprint counts, and archived-entry `restorePreamble`
 * conditions without touching internal Stellar SDK response types.
 */

import { Address, BASE_FEE, xdr } from "@stellar/stellar-sdk";
import type { AssembledTransaction } from "@stellar/stellar-sdk/contract";
import { Api } from "@stellar/stellar-sdk/rpc";

export interface SimulationFootprintSummary {
  readOnlyCount: number;
  readWriteCount: number;
}

export interface SimulationPreflightResult<T> {
  /** True when simulation succeeded without contract error or required state restoration. */
  ok: boolean;
  /** Decoded contract return value when `ok` is true; `undefined` otherwise. */
  result: T | undefined;
  /** Minimum Soroban resource fee in stroops reported by simulation (`0n` on failure). */
  minResourceFeeStroops: bigint;
  /** Total estimated transaction fee in stroops (including base fee and restore fee if needed). */
  totalEstimatedFeeStroops: bigint;
  /** Unique Stellar addresses (`G...` or `C...`) required to sign/authorize this transaction. */
  requiredSigners: string[];
  /** Number of Soroban authorization entries in the simulated invocation. */
  authEntryCount: number;
  /** True when simulation returned a `restorePreamble` indicating expired-TTL ledger entries. */
  restoreNeeded: boolean;
  /** Minimum resource fee in stroops for the footprint restore transaction when `restoreNeeded` is true. */
  restoreFeeStroops?: bigint;
  /** Ledger footprint key counts when available from simulation `transactionData`. */
  footprint?: SimulationFootprintSummary;
  /** Human-readable diagnostic when `ok` is false. */
  error?: string;
}

export interface SimulateAndEstimateOptions {
  /** Skip calling `tx.simulate({ restore: false })` if `tx.simulation` is already populated. */
  skipSimulate?: boolean;
}

interface RustResultErrLike {
  isErr: () => boolean;
  unwrapErr: () => { message?: string } | undefined;
}

function isRustResultErr(value: unknown): value is RustResultErrLike {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<RustResultErrLike>;
  return typeof candidate.isErr === "function" && candidate.isErr() === true;
}

function parseStroops(value: unknown): bigint {
  if (typeof value === "bigint") {
    return value >= 0n ? value : 0n;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      return BigInt(trimmed);
    }
  }
  return 0n;
}

function extractFootprint(transactionData: unknown): SimulationFootprintSummary | undefined {
  if (!transactionData || typeof transactionData !== "object") return undefined;
  const builder = transactionData as {
    getReadOnly?: () => unknown[];
    getReadWrite?: () => unknown[];
    getFootprint?: () => { readOnly?: () => unknown[]; readWrite?: () => unknown[] };
  };
  if (typeof builder.getReadOnly === "function" && typeof builder.getReadWrite === "function") {
    return {
      readOnlyCount: builder.getReadOnly().length,
      readWriteCount: builder.getReadWrite().length,
    };
  }
  if (typeof builder.getFootprint === "function") {
    const fp = builder.getFootprint();
    return {
      readOnlyCount: fp.readOnly?.().length ?? 0,
      readWriteCount: fp.readWrite?.().length ?? 0,
    };
  }
  return undefined;
}

function extractAuthSummary<T>(
  tx: AssembledTransaction<T>,
  sim: Api.SimulateTransactionSuccessResponse,
  footprint: SimulationFootprintSummary | undefined,
): { requiredSigners: string[]; authEntryCount: number } {
  const builtOps = (
    tx.built as { operations?: Array<{ auth?: xdr.SorobanAuthorizationEntry[] }> } | undefined
  )?.operations;
  const authEntries = sim.result?.auth ?? builtOps?.[0]?.auth ?? [];
  const authEntryCount = authEntries.length;

  const nonInvokerSet = new Set<string>();
  let hasSourceAccountAuth = false;

  if (tx.built && typeof tx.needsNonInvokerSigningBy === "function") {
    try {
      for (const signer of tx.needsNonInvokerSigningBy({ includeAlreadySigned: true })) {
        nonInvokerSet.add(signer);
      }
    } catch {
      // Partial/mocked built tx without operations; fall back to simulation auth entries below.
    }
  }

  for (const entry of authEntries) {
    if (!entry || typeof entry.credentials !== "function") continue;
    const creds = entry.credentials();
    const credType = creds.switch();
    if (credType === xdr.SorobanCredentialsType.sorobanCredentialsSourceAccount()) {
      hasSourceAccountAuth = true;
    } else if (credType === xdr.SorobanCredentialsType.sorobanCredentialsAddress()) {
      nonInvokerSet.add(Address.fromScAddress(creds.address().address()).toString());
    }
  }

  const isWrite =
    (footprint?.readWriteCount ?? 0) > 0 || authEntryCount > 0 || hasSourceAccountAuth;
  const required = new Set<string>();

  if (isWrite) {
    const builtSource = (tx.built as { source?: string } | undefined)?.source;
    const validBuiltSource =
      typeof builtSource === "string" &&
      builtSource.length > 0 &&
      builtSource !== "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF"
        ? builtSource
        : undefined;
    const invoker =
      typeof tx.options?.publicKey === "string" && tx.options.publicKey.length > 0
        ? tx.options.publicKey
        : validBuiltSource;
    if (invoker) {
      required.add(invoker);
    }
  }

  for (const signer of nonInvokerSet) {
    required.add(signer);
  }

  return {
    requiredSigners: [...required],
    authEntryCount,
  };
}

function computeInvocationTotalFee<T>(
  tx: AssembledTransaction<T>,
  minResourceFeeStroops: bigint,
): bigint {
  const baseInclusionFee = parseStroops(tx.options?.fee ?? BASE_FEE);
  const builtFee = parseStroops((tx.built as { fee?: unknown } | undefined)?.fee);
  const combinedFee = baseInclusionFee + minResourceFeeStroops;
  return builtFee >= combinedFee && builtFee > 0n ? builtFee : combinedFee;
}

function makeFailedPreflight<T>(error: string): SimulationPreflightResult<T> {
  return {
    ok: false,
    result: undefined,
    minResourceFeeStroops: 0n,
    totalEstimatedFeeStroops: 0n,
    requiredSigners: [],
    authEntryCount: 0,
    restoreNeeded: false,
    error,
  };
}

/**
 * Simulate an {@link AssembledTransaction} (without auto-submitting restores)
 * and return normalized fee, signer, footprint, and restore summaries before
 * prompting a user or agent to sign.
 */
export async function simulateAndEstimate<T>(
  tx: AssembledTransaction<T>,
  options?: SimulateAndEstimateOptions,
): Promise<SimulationPreflightResult<T>> {
  if (!options?.skipSimulate) {
    try {
      await tx.simulate({ restore: false });
    } catch (err) {
      return makeFailedPreflight(err instanceof Error ? err.message : String(err));
    }
  }

  const sim = tx.simulation;
  if (!sim) {
    return makeFailedPreflight("Transaction simulation produced no response.");
  }

  if (Api.isSimulationError(sim)) {
    return makeFailedPreflight(sim.error || "Transaction simulation failed.");
  }

  const successSim = sim as Api.SimulateTransactionSuccessResponse;
  const minResourceFeeStroops = parseStroops(successSim.minResourceFee);
  const footprint = extractFootprint(successSim.transactionData);
  const { requiredSigners, authEntryCount } = extractAuthSummary(tx, successSim, footprint);
  const invocationTotalFee = computeInvocationTotalFee(tx, minResourceFeeStroops);

  const restorePreamble = (
    sim as { restorePreamble?: { minResourceFee?: string; transactionData?: unknown } }
  ).restorePreamble;

  if (Api.isSimulationRestore(sim) || Boolean(restorePreamble)) {
    const restoreFeeStroops = parseStroops(restorePreamble?.minResourceFee);
    return {
      ok: false,
      result: undefined,
      minResourceFeeStroops,
      totalEstimatedFeeStroops: invocationTotalFee + restoreFeeStroops,
      requiredSigners,
      authEntryCount,
      restoreNeeded: true,
      restoreFeeStroops,
      footprint,
      error: `Contract state restoration required before invocation (restore fee: ${restoreFeeStroops} stroops).`,
    };
  }

  let decodedResult: T;
  try {
    decodedResult = tx.result;
  } catch (err) {
    return {
      ok: false,
      result: undefined,
      minResourceFeeStroops,
      totalEstimatedFeeStroops: invocationTotalFee,
      requiredSigners,
      authEntryCount,
      restoreNeeded: false,
      footprint,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  if (isRustResultErr(decodedResult)) {
    const contractErr = decodedResult.unwrapErr();
    const message = contractErr?.message
      ? `Contract error: ${contractErr.message}`
      : "Contract execution returned an error.";
    return {
      ok: false,
      result: undefined,
      minResourceFeeStroops,
      totalEstimatedFeeStroops: invocationTotalFee,
      requiredSigners,
      authEntryCount,
      restoreNeeded: false,
      footprint,
      error: message,
    };
  }

  return {
    ok: true,
    result: decodedResult,
    minResourceFeeStroops,
    totalEstimatedFeeStroops: invocationTotalFee,
    requiredSigners,
    authEntryCount,
    restoreNeeded: false,
    footprint,
  };
}
