/**
 * Contract binding version/interface check.
 *
 * Verifies that the installed `@mindvault/registry-client` bindings match the
 * interface of the deployed `vault-registry` contract — checking method names,
 * parameter arity, parameter names/types, and output shapes against the
 * generated ABI manifest (`generated/abi.json` / `generated/abi.ts`) and the
 * `ScSpecEntry::FunctionV0` entries parsed from deployed WASM bytes.
 *
 * The comparison and message formatting are pure (deterministic, no I/O). Only
 * {@link fetchDeployedMethodSignatures} / {@link fetchDeployedMethodNames}
 * touch the network, and they are injectable via {@link BindingCheckOptions}
 * (or bypassed with {@link BindingCheckOptions.wasmBytes}) so verification and
 * orchestration can be tested without RPC access.
 */

import { Buffer } from "buffer";
import { Networks, type xdr } from "@stellar/stellar-sdk";
import { Client as ContractClient, Spec as ContractSpec } from "@stellar/stellar-sdk/contract";
import { GENERATED_ABI_MANIFEST } from "./generated/abi.js";
import { Client } from "./generated/index.js";
import { networks } from "./networks.js";

/** Version of the installed bindings, surfaced in mismatch warnings. */
export const REGISTRY_CLIENT_VERSION = "0.1.0";

// Any valid-format contract ID works for reading the bindings' embedded spec —
// no network call is made — so we use a fixed, well-formed placeholder.
const SPEC_PROBE_CONTRACT_ID = "CDQKUIADLO5S5WEHEUTTXX2M45WAHVRU2PBEBD6ZGDKMOP5A72FJ3OD4";
const CONSTRUCTOR_FUNC = "__constructor";

export interface MethodParamSpec {
  name: string;
  type: string;
}

export interface MethodSignatureSpec {
  name: string;
  inputs: MethodParamSpec[];
  outputs: string[];
}

export interface ContractAbiManifest {
  version: string;
  methods: Record<string, MethodSignatureSpec>;
}

export type SignatureMismatchReason = "arity" | "param_name" | "param_type" | "return_type";

export interface SignatureMismatch {
  method: string;
  reason: SignatureMismatchReason;
  expected: MethodSignatureSpec;
  actual: MethodSignatureSpec;
  details: string;
}

export interface BindingComparison {
  compatible: boolean;
  /** Methods the bindings expect that the deployed contract does not expose. */
  missingFromContract: string[];
  /** Methods the deployed contract exposes that the bindings do not know about. */
  missingFromBindings: string[];
}

export interface AbiComparison extends BindingComparison {
  missing_methods: string[];
  extra_methods: string[];
  signature_mismatches: SignatureMismatch[];
}

export interface DeployedMethodsQuery {
  contractId: string;
  rpcUrl: string;
  networkPassphrase: string;
}

export interface BindingCheckOptions {
  contractId: string;
  rpcUrl: string;
  networkPassphrase?: string;
  /** Human-readable network label used in messages (e.g. "testnet"). */
  network?: string;
  /** Injectable deployed-method fetcher (legacy name-only mode). */
  fetchContractMethods?: (query: DeployedMethodsQuery) => Promise<string[]>;
  /** Override the binding method set (legacy name-only mode). */
  bindingMethods?: string[];
  /** Injectable deployed-signature fetcher (defaults to {@link fetchDeployedMethodSignatures}). */
  fetchContractSignatures?: (query: DeployedMethodsQuery) => Promise<MethodSignatureSpec[]>;
  /** Override the binding ABI manifest or signature list (defaults to {@link GENERATED_ABI_MANIFEST}). */
  bindingSignatures?: MethodSignatureSpec[] | ContractAbiManifest;
  /** Raw deployed WASM bytes; when supplied, specs are parsed locally without RPC calls. */
  wasmBytes?: Buffer | Uint8Array;
}

export interface BindingCheckResult {
  /** True only when the interfaces match exactly. */
  ok: boolean;
  status: "match" | "mismatch" | "error";
  /** Deterministic, agent-safe message describing the outcome. */
  message: string;
  comparison?: BindingComparison | AbiComparison;
  abiComparison?: AbiComparison;
}

/** Convert an XDR `ScSpecTypeDef` into a deterministic canonical type string. */
export function formatScSpecTypeDef(typeDef: xdr.ScSpecTypeDef): string {
  const kind = typeDef.switch();
  switch (kind.name) {
    case "scSpecTypeVal":
      return "Val";
    case "scSpecTypeBool":
      return "Bool";
    case "scSpecTypeVoid":
      return "Void";
    case "scSpecTypeError":
      return "Error";
    case "scSpecTypeU32":
      return "U32";
    case "scSpecTypeI32":
      return "I32";
    case "scSpecTypeU64":
      return "U64";
    case "scSpecTypeI64":
      return "I64";
    case "scSpecTypeTimepoint":
      return "Timepoint";
    case "scSpecTypeDuration":
      return "Duration";
    case "scSpecTypeU128":
      return "U128";
    case "scSpecTypeI128":
      return "I128";
    case "scSpecTypeU256":
      return "U256";
    case "scSpecTypeI256":
      return "I256";
    case "scSpecTypeBytes":
      return "Bytes";
    case "scSpecTypeString":
      return "String";
    case "scSpecTypeSymbol":
      return "Symbol";
    case "scSpecTypeAddress":
      return "Address";
    case "scSpecTypeMuxedAddress":
      return "MuxedAddress";
    case "scSpecTypeOption":
      return `Option<${formatScSpecTypeDef(typeDef.option().valueType())}>`;
    case "scSpecTypeResult":
      return `Result<${formatScSpecTypeDef(typeDef.result().okType())}, ${formatScSpecTypeDef(typeDef.result().errorType())}>`;
    case "scSpecTypeVec":
      return `Vec<${formatScSpecTypeDef(typeDef.vec().elementType())}>`;
    case "scSpecTypeMap":
      return `Map<${formatScSpecTypeDef(typeDef.map().keyType())}, ${formatScSpecTypeDef(typeDef.map().valueType())}>`;
    case "scSpecTypeTuple":
      return `(${typeDef.tuple().valueTypes().map(formatScSpecTypeDef).join(", ")})`;
    case "scSpecTypeBytesN":
      return `BytesN<${typeDef.bytesN().n()}>`;
    case "scSpecTypeUdt":
      return typeDef.udt().name().toString();
    default:
      return String(kind.name);
  }
}

/** Convert an `xdr.ScSpecFunctionV0` entry into a normalized {@link MethodSignatureSpec}. */
export function functionSpecToSignature(fn: xdr.ScSpecFunctionV0): MethodSignatureSpec {
  return {
    name: fn.name().toString(),
    inputs: fn.inputs().map((input) => ({
      name: input.name().toString(),
      type: formatScSpecTypeDef(input.type()),
    })),
    outputs: fn.outputs().map(formatScSpecTypeDef),
  };
}

function extractFunctionsFromSpec(spec: ContractSpec): MethodSignatureSpec[] {
  return spec
    .funcs()
    .filter((fn) => fn.name().toString() !== CONSTRUCTOR_FUNC)
    .map(functionSpecToSignature)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Parse Soroban `ScSpecEntry::FunctionV0` signatures from spec entries or XDR buffers. */
export function parseSpecEntries(
  entries: Buffer | string | xdr.ScSpecEntry[] | string[],
): MethodSignatureSpec[] {
  const spec = new ContractSpec(entries);
  return extractFunctionsFromSpec(spec);
}

/** Parse Soroban `ScSpecEntry::FunctionV0` entries directly from raw contract WASM bytes. */
export function parseWasmFunctionSpecs(wasm: Buffer | Uint8Array): MethodSignatureSpec[] {
  const buf = Buffer.isBuffer(wasm) ? wasm : Buffer.from(wasm);
  const spec = ContractSpec.fromWasm(buf);
  return extractFunctionsFromSpec(spec);
}

/** Build a sorted {@link ContractAbiManifest} from normalized function signatures. */
export function buildAbiManifest(
  specs: MethodSignatureSpec[],
  version = REGISTRY_CLIENT_VERSION,
): ContractAbiManifest {
  const methods: Record<string, MethodSignatureSpec> = {};
  const sorted = [...specs].sort((a, b) => a.name.localeCompare(b.name));
  for (const spec of sorted) {
    methods[spec.name] = spec;
  }
  return { version, methods };
}

/** Return the generated ABI manifest emitted alongside the installed bindings. */
export function getBindingAbiManifest(): ContractAbiManifest {
  return GENERATED_ABI_MANIFEST;
}

/** Sorted function signatures exposed by the installed registry-client bindings. */
export function getBindingMethodSignatures(): MethodSignatureSpec[] {
  return Object.values(GENERATED_ABI_MANIFEST.methods).sort((a, b) => a.name.localeCompare(b.name));
}

/** Sorted method names exposed by the installed registry-client bindings. */
export function getBindingMethodNames(): string[] {
  // The spec is embedded in the generated Client constructor; the options only
  // need to be well-formed (no network call is made to read the spec).
  const client = new Client({
    contractId: SPEC_PROBE_CONTRACT_ID,
    rpcUrl: networks.testnet.sorobanRpcUrl,
    networkPassphrase: networks.testnet.networkPassphrase,
  });
  return client.spec
    .funcs()
    .map((fn) => fn.name().toString())
    .sort();
}

/**
 * Fetch the deployed contract WASM from Soroban RPC and parse its
 * `ScSpecEntry::FunctionV0` signatures.
 */
export async function fetchDeployedMethodSignatures(
  query: DeployedMethodsQuery,
): Promise<MethodSignatureSpec[]> {
  const deployed = await ContractClient.from({
    contractId: query.contractId,
    rpcUrl: query.rpcUrl,
    networkPassphrase: query.networkPassphrase,
  });
  return extractFunctionsFromSpec(deployed.spec);
}

/** Sorted method names of the deployed contract, read from its on-chain spec. */
export async function fetchDeployedMethodNames(query: DeployedMethodsQuery): Promise<string[]> {
  const sigs = await fetchDeployedMethodSignatures(query);
  return sigs.map((s) => s.name).sort();
}

/** Diff two method sets, reporting drift in both directions. */
export function compareMethodSets(
  bindingMethods: string[],
  contractMethods: string[],
): BindingComparison {
  const bindingSet = new Set(bindingMethods);
  const contractSet = new Set(contractMethods);
  const missingFromContract = bindingMethods.filter((m) => !contractSet.has(m)).sort();
  const missingFromBindings = contractMethods.filter((m) => !bindingSet.has(m)).sort();
  return {
    compatible: missingFromContract.length === 0 && missingFromBindings.length === 0,
    missingFromContract,
    missingFromBindings,
  };
}

function toSignatureMap(
  input: MethodSignatureSpec[] | ContractAbiManifest,
): Map<string, MethodSignatureSpec> {
  const list = Array.isArray(input) ? input : Object.values(input.methods);
  return new Map(list.map((sig) => [sig.name, sig]));
}

function formatSignature(sig: MethodSignatureSpec): string {
  const params = sig.inputs.map((p) => `${p.name}: ${p.type}`).join(", ");
  const ret = sig.outputs.length > 0 ? sig.outputs.join(", ") : "Void";
  return `(${params}) -> ${ret}`;
}

function detectSignatureMismatch(
  expected: MethodSignatureSpec,
  actual: MethodSignatureSpec,
): SignatureMismatch | null {
  if (expected.inputs.length !== actual.inputs.length) {
    return {
      method: expected.name,
      reason: "arity",
      expected,
      actual,
      details: `arity mismatch (expected ${expected.inputs.length} param(s), got ${actual.inputs.length}): expected ${formatSignature(expected)}, got ${formatSignature(actual)}`,
    };
  }

  for (let i = 0; i < expected.inputs.length; i += 1) {
    const expParam = expected.inputs[i];
    const actParam = actual.inputs[i];
    if (expParam.name !== actParam.name) {
      return {
        method: expected.name,
        reason: "param_name",
        expected,
        actual,
        details: `parameter #${i + 1} name mismatch (expected "${expParam.name}", got "${actParam.name}"): expected ${formatSignature(expected)}, got ${formatSignature(actual)}`,
      };
    }
    if (expParam.type !== actParam.type) {
      return {
        method: expected.name,
        reason: "param_type",
        expected,
        actual,
        details: `parameter "${expParam.name}" type mismatch (expected ${expParam.type}, got ${actParam.type}): expected ${formatSignature(expected)}, got ${formatSignature(actual)}`,
      };
    }
  }

  const outputsMatch =
    expected.outputs.length === actual.outputs.length &&
    expected.outputs.every((out, i) => out === actual.outputs[i]);

  if (!outputsMatch) {
    return {
      method: expected.name,
      reason: "return_type",
      expected,
      actual,
      details: `return type mismatch: expected ${formatSignature(expected)}, got ${formatSignature(actual)}`,
    };
  }

  return null;
}

/**
 * Compare two contract ABI specifications across method presence, parameter arity,
 * parameter names/types, and output types.
 */
export function compareAbiSpecs(
  bindingSpecs: MethodSignatureSpec[] | ContractAbiManifest,
  contractSpecs: MethodSignatureSpec[] | ContractAbiManifest,
): AbiComparison {
  const bindingMap = toSignatureMap(bindingSpecs);
  const contractMap = toSignatureMap(contractSpecs);

  const missing_methods = [...bindingMap.keys()].filter((m) => !contractMap.has(m)).sort();
  const extra_methods = [...contractMap.keys()].filter((m) => !bindingMap.has(m)).sort();
  const shared = [...bindingMap.keys()].filter((m) => contractMap.has(m)).sort();

  const signature_mismatches: SignatureMismatch[] = [];
  for (const name of shared) {
    const mismatch = detectSignatureMismatch(bindingMap.get(name)!, contractMap.get(name)!);
    if (mismatch) {
      signature_mismatches.push(mismatch);
    }
  }

  const compatible =
    missing_methods.length === 0 && extra_methods.length === 0 && signature_mismatches.length === 0;

  return {
    compatible,
    missing_methods,
    extra_methods,
    signature_mismatches,
    missingFromContract: missing_methods,
    missingFromBindings: extra_methods,
  };
}

export interface BindingReportContext {
  contractId: string;
  network: string;
  rpcUrl: string;
  clientVersion: string;
  comparison: BindingComparison | AbiComparison;
}

function isAbiComparison(
  comparison: BindingComparison | AbiComparison,
): comparison is AbiComparison {
  return "signature_mismatches" in comparison;
}

/** Render a deterministic report for a comparison (match or mismatch). */
export function formatBindingCheck(ctx: BindingReportContext): string {
  const { contractId, network, rpcUrl, clientVersion, comparison } = ctx;

  if (comparison.compatible) {
    return [
      `registry-client bindings match the deployed contract interface.`,
      `Contract: ${contractId}`,
      `Network: ${network}`,
      `Client version: ${clientVersion}`,
    ].join("\n");
  }

  const missingMethods = isAbiComparison(comparison)
    ? comparison.missing_methods
    : comparison.missingFromContract;
  const extraMethods = isAbiComparison(comparison)
    ? comparison.extra_methods
    : comparison.missingFromBindings;
  const signatureMismatches = isAbiComparison(comparison) ? comparison.signature_mismatches : [];

  const lines = [
    `WARNING: registry-client bindings do not match the deployed contract interface.`,
    `Contract: ${contractId}`,
    `Network: ${network}`,
    `RPC: ${rpcUrl}`,
    `Client version: ${clientVersion}`,
  ];

  if (missingMethods.length > 0) {
    lines.push(
      `missing_methods: ${missingMethods.join(", ")}`,
      `Bindings expect methods the deployed contract is missing: ${missingMethods.join(", ")}`,
      `  → The deployed contract is older than these bindings. Redeploy vault-registry from the current contract source, or point VAULT_REGISTRY_CONTRACT_ID at the up-to-date deployment.`,
    );
  }
  if (extraMethods.length > 0) {
    lines.push(
      `extra_methods: ${extraMethods.join(", ")}`,
      `Deployed contract exposes methods the bindings lack: ${extraMethods.join(", ")}`,
      `  → The bindings are stale. Regenerate them with 'pnpm contract:bindings' and rebuild @mindvault/registry-client.`,
    );
  }
  if (signatureMismatches.length > 0) {
    lines.push(`signature_mismatches (${signatureMismatches.length}):`);
    for (const mismatch of signatureMismatches) {
      lines.push(`  - ${mismatch.method} [${mismatch.reason}]: ${mismatch.details}`);
    }
    lines.push(
      `  → Breaking ABI signature drift detected. Regenerate bindings with 'pnpm contract:bindings' and rebuild @mindvault/registry-client, or redeploy vault-registry.`,
    );
  }
  return lines.join("\n");
}

function buildErrorResult(
  options: BindingCheckOptions,
  network: string,
  clientVersion: string,
  err: unknown,
): BindingCheckResult {
  return {
    ok: false,
    status: "error",
    message: [
      `Could not verify registry-client bindings against the deployed contract.`,
      `Contract: ${options.contractId}`,
      `Network: ${network}`,
      `RPC: ${options.rpcUrl}`,
      `Client version: ${clientVersion}`,
      `Reason: ${err instanceof Error ? err.message : String(err)}`,
      `The contract may be unreachable, not deployed at this ID, or the RPC may be down. Bindings were not validated.`,
    ].join("\n"),
  };
}

/**
 * Compare the installed bindings against the deployed contract and return a
 * deterministic, agent-safe result. By default verifies full ABI signatures
 * (parameter arity, parameter names/types, and output types) against the
 * generated ABI manifest; legacy `bindingMethods` / `fetchContractMethods`
 * callers remain supported.
 */
export async function checkContractBindings(
  options: BindingCheckOptions,
): Promise<BindingCheckResult> {
  const network = options.network ?? "unknown";
  const clientVersion = REGISTRY_CLIENT_VERSION;
  const networkPassphrase = options.networkPassphrase ?? Networks.TESTNET;

  const useLegacyNameOnly =
    options.wasmBytes === undefined &&
    options.bindingSignatures === undefined &&
    options.fetchContractSignatures === undefined &&
    (options.bindingMethods !== undefined || options.fetchContractMethods !== undefined);

  if (useLegacyNameOnly) {
    const bindingMethods = options.bindingMethods ?? getBindingMethodNames();
    const fetchMethods = options.fetchContractMethods ?? fetchDeployedMethodNames;

    let contractMethods: string[];
    try {
      contractMethods = await fetchMethods({
        contractId: options.contractId,
        rpcUrl: options.rpcUrl,
        networkPassphrase,
      });
    } catch (err) {
      return buildErrorResult(options, network, clientVersion, err);
    }

    const comparison = compareMethodSets(bindingMethods, contractMethods);
    const message = formatBindingCheck({
      contractId: options.contractId,
      network,
      rpcUrl: options.rpcUrl,
      clientVersion,
      comparison,
    });
    return {
      ok: comparison.compatible,
      status: comparison.compatible ? "match" : "mismatch",
      message,
      comparison,
    };
  }

  const bindingSignatures = options.bindingSignatures ?? GENERATED_ABI_MANIFEST;

  let contractSignatures: MethodSignatureSpec[];
  try {
    if (options.wasmBytes !== undefined) {
      contractSignatures = parseWasmFunctionSpecs(options.wasmBytes);
    } else {
      const fetchSigs = options.fetchContractSignatures ?? fetchDeployedMethodSignatures;
      contractSignatures = await fetchSigs({
        contractId: options.contractId,
        rpcUrl: options.rpcUrl,
        networkPassphrase,
      });
    }
  } catch (err) {
    return buildErrorResult(options, network, clientVersion, err);
  }

  const abiComparison = compareAbiSpecs(bindingSignatures, contractSignatures);
  const message = formatBindingCheck({
    contractId: options.contractId,
    network,
    rpcUrl: options.rpcUrl,
    clientVersion,
    comparison: abiComparison,
  });
  return {
    ok: abiComparison.compatible,
    status: abiComparison.compatible ? "match" : "mismatch",
    message,
    comparison: abiComparison,
    abiComparison,
  };
}
