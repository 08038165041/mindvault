import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";
import { xdr } from "@stellar/stellar-sdk";
import {
  REGISTRY_CLIENT_VERSION,
  buildAbiManifest,
  checkContractBindings,
  compareAbiSpecs,
  compareMethodSets,
  formatBindingCheck,
  formatScSpecTypeDef,
  getBindingAbiManifest,
  getBindingMethodNames,
  getBindingMethodSignatures,
  parseSpecEntries,
  parseWasmFunctionSpecs,
  type MethodSignatureSpec,
} from "./bindingCheck.js";

function encodeVarUint32(value: number): number[] {
  const bytes: number[] = [];
  let v = value >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    bytes.push(b);
  } while (v !== 0);
  return bytes;
}

function buildWasmWithContractSpec(entries: xdr.ScSpecEntry[]): Buffer {
  const nameBytes = Buffer.from("contractspecv0", "utf8");
  const specPayload = Buffer.concat(entries.map((entry) => entry.toXDR()));
  const sectionBody = Buffer.concat([
    Buffer.from(encodeVarUint32(nameBytes.length)),
    nameBytes,
    specPayload,
  ]);
  return Buffer.concat([
    Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
    Buffer.from([0x00]),
    Buffer.from(encodeVarUint32(sectionBody.length)),
    sectionBody,
  ]);
}

function makeFunctionEntry(
  name: string,
  inputs: Array<{ name: string; type: xdr.ScSpecTypeDef }>,
  outputs: xdr.ScSpecTypeDef[],
): xdr.ScSpecEntry {
  return xdr.ScSpecEntry.scSpecEntryFunctionV0(
    new xdr.ScSpecFunctionV0({
      doc: "",
      name,
      inputs: inputs.map(
        (input) =>
          new xdr.ScSpecFunctionInputV0({
            doc: "",
            name: input.name,
            type: input.type,
          }),
      ),
      outputs,
    }),
  );
}

describe("getBindingMethodNames and ABI manifest parity", () => {
  it("returns the installed bindings' method set (sorted)", () => {
    const methods = getBindingMethodNames();
    // Core methods the MCP server and registry depend on.
    for (const m of ["get", "list", "count", "register", "exists"]) {
      expect(methods).toContain(m);
    }
    expect([...methods]).toEqual([...methods].sort());
  });

  it("matches generated/abi.json and Client.spec signatures exactly", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const abiJson = JSON.parse(
      readFileSync(path.join(here, "generated/abi.json"), "utf8"),
    ) as ReturnType<typeof getBindingAbiManifest>;

    const manifest = getBindingAbiManifest();
    const signatures = getBindingMethodSignatures();

    expect(abiJson).toEqual(manifest);
    expect(Object.keys(manifest.methods).sort()).toEqual(getBindingMethodNames());
    expect(signatures.length).toBe(getBindingMethodNames().length);
    expect(manifest.methods.register).toEqual({
      name: "register",
      inputs: [
        { name: "creator", type: "Address" },
        { name: "id", type: "String" },
        { name: "price", type: "I128" },
        { name: "metadata", type: "String" },
        { name: "tags", type: "Vec<String>" },
      ],
      outputs: ["Result<(), Error>"],
    });
  });
});

describe("ScSpec WASM and XDR parsing", () => {
  it("formats primitive and composite ScSpecTypeDef variants", () => {
    expect(formatScSpecTypeDef(xdr.ScSpecTypeDef.scSpecTypeBool())).toBe("Bool");
    expect(formatScSpecTypeDef(xdr.ScSpecTypeDef.scSpecTypeU32())).toBe("U32");
    expect(formatScSpecTypeDef(xdr.ScSpecTypeDef.scSpecTypeI128())).toBe("I128");
    expect(formatScSpecTypeDef(xdr.ScSpecTypeDef.scSpecTypeString())).toBe("String");
    expect(formatScSpecTypeDef(xdr.ScSpecTypeDef.scSpecTypeAddress())).toBe("Address");
    expect(
      formatScSpecTypeDef(
        xdr.ScSpecTypeDef.scSpecTypeOption(
          new xdr.ScSpecTypeOption({ valueType: xdr.ScSpecTypeDef.scSpecTypeString() }),
        ),
      ),
    ).toBe("Option<String>");
    expect(
      formatScSpecTypeDef(
        xdr.ScSpecTypeDef.scSpecTypeVec(
          new xdr.ScSpecTypeVec({ elementType: xdr.ScSpecTypeDef.scSpecTypeU32() }),
        ),
      ),
    ).toBe("Vec<U32>");
    expect(
      formatScSpecTypeDef(
        xdr.ScSpecTypeDef.scSpecTypeMap(
          new xdr.ScSpecTypeMap({
            keyType: xdr.ScSpecTypeDef.scSpecTypeSymbol(),
            valueType: xdr.ScSpecTypeDef.scSpecTypeVal(),
          }),
        ),
      ),
    ).toBe("Map<Symbol, Val>");
    expect(
      formatScSpecTypeDef(xdr.ScSpecTypeDef.scSpecTypeBytesN(new xdr.ScSpecTypeBytesN({ n: 32 }))),
    ).toBe("BytesN<32>");
    expect(
      formatScSpecTypeDef(
        xdr.ScSpecTypeDef.scSpecTypeUdt(new xdr.ScSpecTypeUdt({ name: "Resource" })),
      ),
    ).toBe("Resource");
  });

  it("parses ScSpecEntry::FunctionV0 from raw WASM bytes and skips __constructor", () => {
    const entries = [
      makeFunctionEntry("__constructor", [], []),
      makeFunctionEntry(
        "register",
        [
          { name: "creator", type: xdr.ScSpecTypeDef.scSpecTypeAddress() },
          { name: "price", type: xdr.ScSpecTypeDef.scSpecTypeI128() },
        ],
        [xdr.ScSpecTypeDef.scSpecTypeVoid()],
      ),
      makeFunctionEntry("count", [], [xdr.ScSpecTypeDef.scSpecTypeU32()]),
    ];

    const wasm = buildWasmWithContractSpec(entries);
    const parsedFromWasm = parseWasmFunctionSpecs(new Uint8Array(wasm));
    const parsedFromXdr = parseSpecEntries(entries);

    expect(parsedFromWasm).toEqual([
      { name: "count", inputs: [], outputs: ["U32"] },
      {
        name: "register",
        inputs: [
          { name: "creator", type: "Address" },
          { name: "price", type: "I128" },
        ],
        outputs: ["Void"],
      },
    ]);
    expect(parsedFromXdr).toEqual(parsedFromWasm);
  });
});

describe("compareMethodSets", () => {
  it("is compatible when the sets are equal", () => {
    const cmp = compareMethodSets(["get", "list"], ["list", "get"]);
    expect(cmp).toEqual({ compatible: true, missingFromContract: [], missingFromBindings: [] });
  });

  it("reports methods the deployed contract is missing", () => {
    const cmp = compareMethodSets(["get", "list", "set_tags"], ["get", "list"]);
    expect(cmp.compatible).toBe(false);
    expect(cmp.missingFromContract).toEqual(["set_tags"]);
    expect(cmp.missingFromBindings).toEqual([]);
  });

  it("reports methods the bindings are missing", () => {
    const cmp = compareMethodSets(["get"], ["get", "new_thing"]);
    expect(cmp.compatible).toBe(false);
    expect(cmp.missingFromContract).toEqual([]);
    expect(cmp.missingFromBindings).toEqual(["new_thing"]);
  });
});

describe("compareAbiSpecs", () => {
  const baseline: MethodSignatureSpec[] = [
    {
      name: "get",
      inputs: [{ name: "id", type: "String" }],
      outputs: ["Result<Resource, Error>"],
    },
    {
      name: "set_price",
      inputs: [
        { name: "id", type: "String" },
        { name: "new_price", type: "I128" },
      ],
      outputs: ["Result<(), Error>"],
    },
  ];

  it("passes cleanly when ABI specs are identical", () => {
    const manifest = buildAbiManifest(baseline);
    const cmp = compareAbiSpecs(manifest, [...baseline].reverse());
    expect(cmp).toEqual({
      compatible: true,
      missing_methods: [],
      extra_methods: [],
      signature_mismatches: [],
      missingFromContract: [],
      missingFromBindings: [],
    });
  });

  it("detects parameter arity drift on a same-named method", () => {
    const deployed: MethodSignatureSpec[] = [
      baseline[0],
      {
        name: "set_price",
        inputs: [
          { name: "id", type: "String" },
          { name: "new_price", type: "I128" },
          { name: "caller", type: "Address" },
        ],
        outputs: ["Result<(), Error>"],
      },
    ];
    const cmp = compareAbiSpecs(baseline, deployed);
    expect(cmp.compatible).toBe(false);
    expect(cmp.missing_methods).toEqual([]);
    expect(cmp.extra_methods).toEqual([]);
    expect(cmp.signature_mismatches).toHaveLength(1);
    expect(cmp.signature_mismatches[0].method).toBe("set_price");
    expect(cmp.signature_mismatches[0].reason).toBe("arity");
    expect(cmp.signature_mismatches[0].details).toContain("expected 2 param(s), got 3");
  });

  it("detects parameter name and parameter type drift on a same-named method", () => {
    const renamedParam: MethodSignatureSpec[] = [
      baseline[0],
      {
        name: "set_price",
        inputs: [
          { name: "resource_id", type: "String" },
          { name: "new_price", type: "I128" },
        ],
        outputs: ["Result<(), Error>"],
      },
    ];
    const nameCmp = compareAbiSpecs(baseline, renamedParam);
    expect(nameCmp.compatible).toBe(false);
    expect(nameCmp.signature_mismatches[0].reason).toBe("param_name");

    const retypedParam: MethodSignatureSpec[] = [
      baseline[0],
      {
        name: "set_price",
        inputs: [
          { name: "id", type: "String" },
          { name: "new_price", type: "U64" },
        ],
        outputs: ["Result<(), Error>"],
      },
    ];
    const typeCmp = compareAbiSpecs(baseline, retypedParam);
    expect(typeCmp.compatible).toBe(false);
    expect(typeCmp.signature_mismatches[0].reason).toBe("param_type");
    expect(typeCmp.signature_mismatches[0].details).toContain("expected I128, got U64");
  });

  it("detects return shape drift on a same-named method", () => {
    const deployed: MethodSignatureSpec[] = [
      {
        name: "get",
        inputs: [{ name: "id", type: "String" }],
        outputs: ["Option<Resource>"],
      },
      baseline[1],
    ];
    const cmp = compareAbiSpecs(baseline, deployed);
    expect(cmp.compatible).toBe(false);
    expect(cmp.signature_mismatches).toHaveLength(1);
    expect(cmp.signature_mismatches[0].method).toBe("get");
    expect(cmp.signature_mismatches[0].reason).toBe("return_type");
  });
});

describe("formatBindingCheck", () => {
  const base = {
    contractId: "CDQK...TEST",
    network: "testnet",
    rpcUrl: "https://soroban-testnet.stellar.org",
    clientVersion: REGISTRY_CLIENT_VERSION,
  };

  it("renders a concise match message with contract, network, and version", () => {
    const msg = formatBindingCheck({
      ...base,
      comparison: { compatible: true, missingFromContract: [], missingFromBindings: [] },
    });
    expect(msg).toContain("match the deployed contract interface");
    expect(msg).toContain("CDQK...TEST");
    expect(msg).toContain("testnet");
    expect(msg).toContain(REGISTRY_CLIENT_VERSION);
  });

  it("renders a mismatch warning with categorized missing_methods, extra_methods, and signature_mismatches", () => {
    const expected: MethodSignatureSpec = {
      name: "set_price",
      inputs: [
        { name: "id", type: "String" },
        { name: "new_price", type: "I128" },
      ],
      outputs: ["Result<(), Error>"],
    };
    const actual: MethodSignatureSpec = {
      name: "set_price",
      inputs: [
        { name: "id", type: "String" },
        { name: "new_price", type: "U64" },
      ],
      outputs: ["Result<(), Error>"],
    };

    const msg = formatBindingCheck({
      ...base,
      comparison: {
        compatible: false,
        missing_methods: ["set_tags"],
        extra_methods: ["new_thing"],
        signature_mismatches: [
          {
            method: "set_price",
            reason: "param_type",
            expected,
            actual,
            details: 'parameter "new_price" type mismatch (expected I128, got U64)',
          },
        ],
        missingFromContract: ["set_tags"],
        missingFromBindings: ["new_thing"],
      },
    });
    expect(msg).toContain("WARNING");
    expect(msg).toContain("CDQK...TEST");
    expect(msg).toContain("testnet");
    expect(msg).toContain(REGISTRY_CLIENT_VERSION);
    expect(msg).toContain("missing_methods: set_tags");
    expect(msg).toContain("extra_methods: new_thing");
    expect(msg).toContain("signature_mismatches (1):");
    expect(msg).toContain("set_price [param_type]");
    expect(msg).toContain("Redeploy vault-registry");
    expect(msg).toContain("pnpm contract:bindings");
  });
});

describe("checkContractBindings", () => {
  const opts = {
    contractId: "CDQK...TEST",
    rpcUrl: "https://soroban-testnet.stellar.org",
    networkPassphrase: "Test SDF Network ; September 2015",
    network: "testnet",
  };

  it("returns status 'match' when the deployed methods equal the bindings (legacy name-only)", async () => {
    const result = await checkContractBindings({
      ...opts,
      bindingMethods: ["get", "list"],
      fetchContractMethods: async () => ["list", "get"],
    });
    expect(result.ok).toBe(true);
    expect(result.status).toBe("match");
    expect(result.message).toContain("match the deployed contract interface");
  });

  it("returns status 'mismatch' with a clear warning when interfaces drift (legacy name-only)", async () => {
    const result = await checkContractBindings({
      ...opts,
      bindingMethods: ["get", "list", "set_tags"],
      fetchContractMethods: async () => ["get", "list"],
    });
    expect(result.ok).toBe(false);
    expect(result.status).toBe("mismatch");
    expect(result.message).toContain("WARNING");
    expect(result.message).toContain("set_tags");
    expect(result.comparison?.missingFromContract).toEqual(["set_tags"]);
  });

  it("returns status 'match' when WASM ScSpecEntry::FunctionV0 specs match the binding manifest", async () => {
    const entries = [
      makeFunctionEntry("count", [], [xdr.ScSpecTypeDef.scSpecTypeU32()]),
      makeFunctionEntry(
        "exists",
        [{ name: "id", type: xdr.ScSpecTypeDef.scSpecTypeString() }],
        [xdr.ScSpecTypeDef.scSpecTypeBool()],
      ),
    ];
    const wasmBytes = buildWasmWithContractSpec(entries);
    const bindingSignatures = buildAbiManifest([
      { name: "count", inputs: [], outputs: ["U32"] },
      { name: "exists", inputs: [{ name: "id", type: "String" }], outputs: ["Bool"] },
    ]);

    const result = await checkContractBindings({
      ...opts,
      bindingSignatures,
      wasmBytes,
    });
    expect(result.ok).toBe(true);
    expect(result.status).toBe("match");
    expect(result.abiComparison?.compatible).toBe(true);
  });

  it("fails with signature_mismatches when method names match but parameter types/arity differ", async () => {
    const wasmBytes = buildWasmWithContractSpec([
      makeFunctionEntry(
        "register",
        [
          { name: "creator", type: xdr.ScSpecTypeDef.scSpecTypeAddress() },
          { name: "id", type: xdr.ScSpecTypeDef.scSpecTypeString() },
          // Changed from I128 to U64
          { name: "price", type: xdr.ScSpecTypeDef.scSpecTypeU64() },
        ],
        [xdr.ScSpecTypeDef.scSpecTypeVoid()],
      ),
    ]);

    const bindingSignatures: MethodSignatureSpec[] = [
      {
        name: "register",
        inputs: [
          { name: "creator", type: "Address" },
          { name: "id", type: "String" },
          { name: "price", type: "I128" },
        ],
        outputs: ["Void"],
      },
    ];

    const result = await checkContractBindings({
      ...opts,
      bindingSignatures,
      wasmBytes,
    });
    expect(result.ok).toBe(false);
    expect(result.status).toBe("mismatch");
    expect(result.abiComparison?.missing_methods).toEqual([]);
    expect(result.abiComparison?.extra_methods).toEqual([]);
    expect(result.abiComparison?.signature_mismatches).toHaveLength(1);
    expect(result.abiComparison?.signature_mismatches[0].reason).toBe("param_type");
    expect(result.message).toContain("signature_mismatches");
    expect(result.message).toContain("register [param_type]");
  });

  it("returns status 'error' with a deterministic, safe message when signature fetch or WASM parsing fails", async () => {
    const rpcFailure = await checkContractBindings({
      ...opts,
      fetchContractSignatures: async () => {
        throw new Error("RPC unreachable");
      },
    });
    expect(rpcFailure.ok).toBe(false);
    expect(rpcFailure.status).toBe("error");
    expect(rpcFailure.message).toContain("Could not verify registry-client bindings");
    expect(rpcFailure.message).toContain("RPC unreachable");
    expect(rpcFailure.message).toContain(opts.contractId);

    const badWasm = await checkContractBindings({
      ...opts,
      wasmBytes: Buffer.from("not-wasm"),
    });
    expect(badWasm.ok).toBe(false);
    expect(badWasm.status).toBe("error");
    expect(badWasm.message).toContain("Invalid WASM");
  });
});
