#!/usr/bin/env node
// Generate TypeScript bindings for the deployed vault-registry contract and
// flatten them into packages/registry-client/src/generated/index.ts, plus emit
// the corresponding ABI manifest (abi.json and abi.ts) for signature checking.
//
// `stellar contract bindings typescript` writes a full sub-package (its own
// package.json, tsconfig, src/) which would nest inside our workspace and
// confuse pnpm. We only need the generated source — this script unwraps it.
//
// Override the contract ID or network by setting env vars:
//   VAULT_REGISTRY_CONTRACT_ID=C...  STELLAR_NETWORK=testnet  pnpm contract:bindings
// Or generate from a locally built wasm (preferred when changing the contract):
//   CONTRACT_WASM=contract/target/wasm32v1-none/release/vault_registry.wasm  pnpm contract:bindings
// Pass --abi-only to regenerate abi.json and abi.ts from the existing generated/index.ts.

import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ABI_ONLY = process.argv.includes("--abi-only");

const CONTRACT_WASM = process.env.CONTRACT_WASM;
const CONTRACT_ID =
  process.env.VAULT_REGISTRY_CONTRACT_ID ??
  "CDQKUIADLO5S5WEHEUTTXX2M45WAHVRU2PBEBD6ZGDKMOP5A72FJ3OD4";
const NETWORK = process.env.STELLAR_NETWORK ?? "testnet";

const tmpDir = path.join(root, "packages/registry-client/bindings-tmp");
const outDir = path.join(root, "packages/registry-client/src/generated");
const outIndexPath = path.join(outDir, "index.ts");
const outAbiJsonPath = path.join(outDir, "abi.json");
const outAbiTsPath = path.join(outDir, "abi.ts");

function formatScSpecTypeDef(typeDef) {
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

function buildAbiManifestFromSpecEntries(base64Entries, version) {
  const require = createRequire(path.join(root, "packages/registry-client/package.json"));
  const { Spec } = require("@stellar/stellar-sdk/contract");
  const spec = new Spec(base64Entries);

  const methods = {};
  const funcs = spec
    .funcs()
    .filter((fn) => fn.name().toString() !== "__constructor")
    .sort((a, b) => a.name().toString().localeCompare(b.name().toString()));

  for (const fn of funcs) {
    const name = fn.name().toString();
    methods[name] = {
      name,
      inputs: fn.inputs().map((input) => ({
        name: input.name().toString(),
        type: formatScSpecTypeDef(input.type()),
      })),
      outputs: fn.outputs().map(formatScSpecTypeDef),
    };
  }

  return { version, methods };
}

function extractSpecEntriesFromGeneratedIndex(source) {
  const match = source.match(/new ContractSpec\(\[\s*([\s\S]*?)\s*\]\)/);
  if (!match) {
    throw new Error("Could not locate ContractSpec entries in generated/index.ts");
  }
  return JSON.parse(`[${match[1]}]`);
}

if (!ABI_ONLY) {
  rmSync(tmpDir, { recursive: true, force: true });

  let bindingsCmd;
  if (CONTRACT_WASM) {
    if (!existsSync(CONTRACT_WASM)) {
      console.error(`CONTRACT_WASM not found: ${CONTRACT_WASM}`);
      process.exit(1);
    }
    bindingsCmd = `stellar contract bindings typescript --wasm "${CONTRACT_WASM}" --output-dir "${tmpDir}" --overwrite`;
  } else {
    bindingsCmd = `stellar contract bindings typescript --network ${NETWORK} --contract-id ${CONTRACT_ID} --output-dir "${tmpDir}" --overwrite`;
  }

  execSync(bindingsCmd, { stdio: "inherit" });

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  renameSync(path.join(tmpDir, "src/index.ts"), outIndexPath);
  rmSync(tmpDir, { recursive: true, force: true });
}

const pkgJson = JSON.parse(
  readFileSync(path.join(root, "packages/registry-client/package.json"), "utf8"),
);
const generatedSource = readFileSync(outIndexPath, "utf8");
const base64Entries = extractSpecEntriesFromGeneratedIndex(generatedSource);
const abiManifest = buildAbiManifestFromSpecEntries(base64Entries, pkgJson.version);

writeFileSync(outAbiJsonPath, `${JSON.stringify(abiManifest, null, 2)}\n`, "utf8");
writeFileSync(
  outAbiTsPath,
  [
    "// Auto-generated by scripts/generate-bindings.mjs. Do not edit manually.",
    'import type { ContractAbiManifest } from "../bindingCheck.js";',
    "",
    `export const GENERATED_ABI_MANIFEST: ContractAbiManifest = ${JSON.stringify(abiManifest, null, 2)};`,
    "",
  ].join("\n"),
  "utf8",
);

// The Stellar CLI emits its own formatting, which `pnpm format:check` (and CI)
// then rejects. Format on generation so a regenerated binding never lands the
// repo in a failing state.
execSync(`pnpm exec prettier --write "${outIndexPath}" "${outAbiJsonPath}" "${outAbiTsPath}"`, {
  cwd: root,
  stdio: "inherit",
});

console.log(`✅ Bindings written to ${path.relative(root, outDir)}/index.ts`);
console.log(`✅ ABI manifest written to ${path.relative(root, outAbiJsonPath)}`);
