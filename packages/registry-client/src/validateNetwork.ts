import { isValidContractId, looksLikeSecretSeed } from "./identifiers.js";
import { rpc } from "@stellar/stellar-sdk";
import {
  getNetworkPreset,
  type NetworkPreset,
  type StellarDeploymentNetwork,
  resolveStellarNetwork,
} from "./networks.js";

/** x402 network strings accepted by MindVault. */
export const X402_NETWORK_IDS = {
  testnet: "stellar:testnet",
  mainnet: "stellar:pubnet",
} as const;

/** Aliases that map to the canonical mainnet x402 id. */
const MAINNET_X402_ALIASES = new Set(["stellar:pubnet", "stellar:mainnet"]);

export interface NetworkConfigInput {
  stellarNetwork: StellarDeploymentNetwork;
  x402Network: string;
  sorobanRpcUrl: string;
  horizonUrl?: string;
  usdcSacContractId?: string;
  registryContractId?: string;
  networkPassphrase?: string;
  /**
   * When true, uninferrable custom/proxy RPC or Horizon hostnames are rejected.
   * Defaults to false so self-hosted or proxy URLs pass static checks and can
   * be verified at runtime via {@link verifyRpcMatchesNetwork}.
   */
  requireKnownRpcHost?: boolean;
}

export interface NetworkValidationIssue {
  field: string;
  message: string;
}

export interface VerifyRpcNetworkOptions {
  stellarNetwork: StellarDeploymentNetwork;
  sorobanRpcUrl: string;
  /** Injectable RPC `getNetwork()` probe for deterministic unit testing. */
  getNetwork?: (rpcUrl: string) => Promise<{ passphrase: string }>;
  /** Optional timeout in milliseconds for the live RPC probe (default 5000). */
  timeoutMs?: number;
}

export interface RpcNetworkVerificationResult {
  ok: boolean;
  status: "match" | "mismatch" | "error";
  expectedPassphrase: string;
  actualPassphrase?: string;
  issue?: NetworkValidationIssue;
}

function getOtherNetwork(network: StellarDeploymentNetwork): StellarDeploymentNetwork {
  return network === "testnet" ? "mainnet" : "testnet";
}

function parseHttpUrl(rawUrl: string): URL | undefined {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed;
    }
  } catch {
    // invalid URL handled by callers
  }
  return undefined;
}

/** Normalize x402 network id (accept stellar:mainnet as alias for stellar:pubnet). */
export function normalizeX402Network(network: string): string {
  const trimmed = network.trim();
  if (MAINNET_X402_ALIASES.has(trimmed)) return X402_NETWORK_IDS.mainnet;
  return trimmed;
}

/** Infer deployment network from an x402 network string. */
export function inferNetworkFromX402(network: string): StellarDeploymentNetwork | undefined {
  const normalized = normalizeX402Network(network);
  if (normalized === X402_NETWORK_IDS.testnet) return "testnet";
  if (normalized === X402_NETWORK_IDS.mainnet) return "mainnet";
  return undefined;
}

/** Infer deployment network from a Soroban RPC URL hostname. */
export function inferNetworkFromRpcUrl(rpcUrl: string): StellarDeploymentNetwork | undefined {
  const parsed = parseHttpUrl(rpcUrl);
  if (!parsed) return undefined;
  const host = parsed.hostname.toLowerCase();
  if (host.includes("testnet")) return "testnet";
  if (host === "soroban.stellar.org" || host.includes("mainnet") || host.includes("pubnet")) {
    return "mainnet";
  }
  return undefined;
}

/** Infer deployment network from a Horizon URL hostname. */
export function inferNetworkFromHorizonUrl(
  horizonUrl: string,
): StellarDeploymentNetwork | undefined {
  const parsed = parseHttpUrl(horizonUrl);
  if (!parsed) return undefined;
  const host = parsed.hostname.toLowerCase();
  if (host.includes("testnet")) return "testnet";
  if (host === "horizon.stellar.org" || host.includes("mainnet") || host.includes("pubnet")) {
    return "mainnet";
  }
  return undefined;
}

/** Stellar network passphrase for the given x402 network id. */
export function networkPassphraseForX402(x402Network: string): string {
  const inferred = inferNetworkFromX402(x402Network);
  if (!inferred) {
    throw new Error(
      `Unsupported NETWORK value "${x402Network}". Use stellar:testnet or stellar:pubnet.`,
    );
  }
  return getNetworkPreset(inferred).networkPassphrase;
}

/**
 * Validate that network-related settings are internally consistent.
 * Returns a list of issues; an empty list means the config is valid.
 */
export function validateNetworkConfig(input: NetworkConfigInput): NetworkValidationIssue[] {
  const preset = getNetworkPreset(input.stellarNetwork);
  const otherNetwork = getOtherNetwork(input.stellarNetwork);
  const otherPreset = getNetworkPreset(otherNetwork);
  const issues: NetworkValidationIssue[] = [];

  const normalizedX402 = normalizeX402Network(input.x402Network);
  const x402Inferred = inferNetworkFromX402(normalizedX402);
  if (!x402Inferred) {
    issues.push({
      field: "NETWORK",
      message: `Unsupported x402 network "${input.x402Network}". Use stellar:testnet or stellar:pubnet.`,
    });
  } else if (x402Inferred !== input.stellarNetwork) {
    issues.push({
      field: "NETWORK",
      message: `NETWORK=${input.x402Network} (${x402Inferred}) does not match STELLAR_NETWORK=${input.stellarNetwork}.`,
    });
  } else if (normalizedX402 !== preset.x402Network) {
    issues.push({
      field: "NETWORK",
      message: `NETWORK should be ${preset.x402Network} for STELLAR_NETWORK=${input.stellarNetwork}.`,
    });
  }

  const parsedRpcUrl = parseHttpUrl(input.sorobanRpcUrl);
  if (!parsedRpcUrl) {
    issues.push({
      field: "SOROBAN_RPC_URL",
      message: `SOROBAN_RPC_URL="${input.sorobanRpcUrl}" is not a valid http(s) URL.`,
    });
  } else {
    const rpcHost = parsedRpcUrl.hostname.toLowerCase();
    const otherHorizonHost = new URL(otherPreset.horizonUrl).hostname.toLowerCase();
    const sameHorizonHost = new URL(preset.horizonUrl).hostname.toLowerCase();
    if (rpcHost === otherHorizonHost) {
      issues.push({
        field: "SOROBAN_RPC_URL",
        message: `SOROBAN_RPC_URL points to ${otherNetwork} Horizon (${rpcHost}) instead of ${input.stellarNetwork} Soroban RPC.`,
      });
    } else if (rpcHost === sameHorizonHost) {
      issues.push({
        field: "SOROBAN_RPC_URL",
        message: `SOROBAN_RPC_URL points to Horizon (${rpcHost}) instead of a Soroban RPC endpoint.`,
      });
    } else {
      const rpcInferred = inferNetworkFromRpcUrl(input.sorobanRpcUrl);
      if (!rpcInferred && input.requireKnownRpcHost) {
        issues.push({
          field: "SOROBAN_RPC_URL",
          message: `Cannot infer network from SOROBAN_RPC_URL="${input.sorobanRpcUrl}".`,
        });
      } else if (rpcInferred && rpcInferred !== input.stellarNetwork) {
        issues.push({
          field: "SOROBAN_RPC_URL",
          message: `SOROBAN_RPC_URL points to ${rpcInferred} but STELLAR_NETWORK=${input.stellarNetwork}.`,
        });
      }
    }
  }

  if (input.horizonUrl !== undefined) {
    const parsedHorizonUrl = parseHttpUrl(input.horizonUrl);
    if (!parsedHorizonUrl) {
      issues.push({
        field: "HORIZON_URL",
        message: `HORIZON_URL="${input.horizonUrl}" is not a valid http(s) URL.`,
      });
    } else {
      const horizonHost = parsedHorizonUrl.hostname.toLowerCase();
      const otherRpcHost = new URL(otherPreset.sorobanRpcUrl).hostname.toLowerCase();
      const sameRpcHost = new URL(preset.sorobanRpcUrl).hostname.toLowerCase();
      if (horizonHost === otherRpcHost) {
        issues.push({
          field: "HORIZON_URL",
          message: `HORIZON_URL points to ${otherNetwork} Soroban RPC (${horizonHost}) instead of ${input.stellarNetwork} Horizon.`,
        });
      } else if (horizonHost === sameRpcHost) {
        issues.push({
          field: "HORIZON_URL",
          message: `HORIZON_URL points to Soroban RPC (${horizonHost}) instead of a Horizon endpoint.`,
        });
      } else {
        const horizonInferred = inferNetworkFromHorizonUrl(input.horizonUrl);
        if (!horizonInferred && input.requireKnownRpcHost) {
          issues.push({
            field: "HORIZON_URL",
            message: `Cannot infer network from HORIZON_URL="${input.horizonUrl}".`,
          });
        } else if (horizonInferred && horizonInferred !== input.stellarNetwork) {
          issues.push({
            field: "HORIZON_URL",
            message: `HORIZON_URL points to ${horizonInferred} but STELLAR_NETWORK=${input.stellarNetwork}.`,
          });
        }
      }
    }
  }

  if (input.usdcSacContractId !== undefined) {
    const trimmedUsdcId = input.usdcSacContractId.trim();
    if (!trimmedUsdcId) {
      issues.push({
        field: "USDC_CONTRACT_ID",
        message: `USDC_CONTRACT_ID cannot be empty for STELLAR_NETWORK=${input.stellarNetwork}.`,
      });
    } else if (trimmedUsdcId === otherPreset.usdcSacContractId) {
      issues.push({
        field: "USDC_CONTRACT_ID",
        message: `USDC_CONTRACT_ID (${trimmedUsdcId}) is the canonical ${otherNetwork} USDC SAC, not ${input.stellarNetwork}.`,
      });
    } else if (trimmedUsdcId !== preset.usdcSacContractId) {
      issues.push({
        field: "USDC_CONTRACT_ID",
        message: `USDC_CONTRACT_ID does not match the canonical ${input.stellarNetwork} USDC SAC.`,
      });
    }
  }

  if (input.usdcSacContractId) {
    if (!isValidContractId(input.usdcSacContractId)) {
      const detail = looksLikeSecretSeed(input.usdcSacContractId)
        ? "received a secret seed ([REDACTED]) instead of a contract ID (C...)"
        : "not a valid Stellar contract ID (C... with valid StrKey checksum)";
      issues.push({
        field: "USDC_CONTRACT_ID",
        message: `USDC_CONTRACT_ID is invalid: ${detail}.`,
      });
    } else if (input.usdcSacContractId !== preset.usdcSacContractId) {
      issues.push({
        field: "USDC_CONTRACT_ID",
        message: `USDC_CONTRACT_ID does not match the canonical ${input.stellarNetwork} USDC SAC.`,
      });
    }
  }

  if (input.registryContractId) {
    if (!isValidContractId(input.registryContractId)) {
      const detail = looksLikeSecretSeed(input.registryContractId)
        ? "received a secret seed ([REDACTED]) instead of a contract ID (C...)"
        : "not a valid Stellar contract ID (C... with valid StrKey checksum)";
      issues.push({
        field: "VAULT_REGISTRY_CONTRACT_ID",
        message: `VAULT_REGISTRY_CONTRACT_ID is invalid: ${detail}.`,
  if (input.registryContractId !== undefined) {
    const trimmedRegistryId = input.registryContractId.trim();
    if (trimmedRegistryId) {
      if (otherPreset.defaultRegistryContractId === trimmedRegistryId) {
        issues.push({
          field: "VAULT_REGISTRY_CONTRACT_ID",
          message: `Registry contract ID (${trimmedRegistryId}) belongs to ${otherNetwork}, not ${input.stellarNetwork}.`,
        });
      } else if (
        trimmedRegistryId === preset.usdcSacContractId ||
        trimmedRegistryId === otherPreset.usdcSacContractId
      ) {
        issues.push({
          field: "VAULT_REGISTRY_CONTRACT_ID",
          message: `VAULT_REGISTRY_CONTRACT_ID (${trimmedRegistryId}) is a USDC SAC contract ID, not a vault-registry contract.`,
        });
      }
    }
  }

  if (input.networkPassphrase !== undefined) {
    if (input.networkPassphrase === otherPreset.networkPassphrase) {
      issues.push({
        field: "NETWORK_PASSPHRASE",
        message: `NETWORK_PASSPHRASE belongs to ${otherNetwork}, not ${input.stellarNetwork}.`,
      });
    } else if (input.networkPassphrase !== preset.networkPassphrase) {
      issues.push({
        field: "NETWORK_PASSPHRASE",
        message: `NETWORK_PASSPHRASE does not match ${input.stellarNetwork} (${preset.networkPassphrase}).`,
      });
    } else if (
      preset.defaultRegistryContractId &&
      input.registryContractId !== preset.defaultRegistryContractId &&
      input.stellarNetwork === "testnet"
    ) {
      // Custom testnet contract IDs are allowed — only warn when clearly cross-network.
      const otherPreset = getNetworkPreset(
        input.stellarNetwork === "testnet" ? "mainnet" : "testnet",
      );
      if (otherPreset.defaultRegistryContractId === input.registryContractId) {
        issues.push({
          field: "VAULT_REGISTRY_CONTRACT_ID",
          message: `Registry contract ID belongs to ${otherPreset.stellarNetwork}, not ${input.stellarNetwork}.`,
        });
      }
    }
  }

  return issues;
}

/**
 * Probe a Soroban RPC endpoint with `getNetwork()` and verify its advertised
 * network passphrase matches `options.stellarNetwork`. Useful for startup checks
 * when `SOROBAN_RPC_URL` points to a self-hosted node or proxy.
 */
export async function verifyRpcMatchesNetwork(
  options: VerifyRpcNetworkOptions,
): Promise<RpcNetworkVerificationResult> {
  const preset = getNetworkPreset(options.stellarNetwork);
  const otherNetwork = getOtherNetwork(options.stellarNetwork);
  const otherPreset = getNetworkPreset(otherNetwork);
  const expectedPassphrase = preset.networkPassphrase;

  const parsedUrl = parseHttpUrl(options.sorobanRpcUrl);
  if (!parsedUrl) {
    return {
      ok: false,
      status: "error",
      expectedPassphrase,
      issue: {
        field: "SOROBAN_RPC_URL",
        message: `SOROBAN_RPC_URL="${options.sorobanRpcUrl}" is not a valid http(s) URL.`,
      },
    };
  }

  const probe =
    options.getNetwork ??
    (async (rpcUrl: string) => {
      const server = new rpc.Server(rpcUrl, {
        allowHttp: parsedUrl.protocol === "http:",
      });
      return server.getNetwork();
    });

  const timeoutMs = options.timeoutMs ?? 5_000;
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    const networkInfo = await Promise.race([
      probe(options.sorobanRpcUrl),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`RPC getNetwork() probe timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);

    const actualPassphrase = networkInfo?.passphrase;
    if (!actualPassphrase) {
      return {
        ok: false,
        status: "error",
        expectedPassphrase,
        issue: {
          field: "SOROBAN_RPC_URL",
          message: `SOROBAN_RPC_URL="${options.sorobanRpcUrl}" returned an empty network passphrase.`,
        },
      };
    }

    if (actualPassphrase === expectedPassphrase) {
      return {
        ok: true,
        status: "match",
        expectedPassphrase,
        actualPassphrase,
      };
    }

    const detail =
      actualPassphrase === otherPreset.networkPassphrase
        ? `SOROBAN_RPC_URL="${options.sorobanRpcUrl}" serves ${otherNetwork} ("${actualPassphrase}"), not ${options.stellarNetwork} ("${expectedPassphrase}").`
        : `SOROBAN_RPC_URL="${options.sorobanRpcUrl}" returned passphrase "${actualPassphrase}", expected "${expectedPassphrase}" for ${options.stellarNetwork}.`;

    return {
      ok: false,
      status: "mismatch",
      expectedPassphrase,
      actualPassphrase,
      issue: {
        field: "SOROBAN_RPC_URL",
        message: detail,
      },
    };
  } catch (err) {
    return {
      ok: false,
      status: "error",
      expectedPassphrase,
      issue: {
        field: "SOROBAN_RPC_URL",
        message: `Failed to verify RPC network via getNetwork() at "${options.sorobanRpcUrl}": ${err instanceof Error ? err.message : String(err)}`,
      },
    };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/** Apply network preset defaults to env vars that were not explicitly set. */
export function applyNetworkEnvDefaults(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const stellarNetwork = resolveStellarNetwork(env.STELLAR_NETWORK);
  const preset: NetworkPreset = getNetworkPreset(stellarNetwork);

  return {
    ...env,
    STELLAR_NETWORK: stellarNetwork,
    NETWORK: env.NETWORK ?? preset.x402Network,
    SOROBAN_RPC_URL: env.SOROBAN_RPC_URL ?? preset.sorobanRpcUrl,
    USDC_CONTRACT_ID: env.USDC_CONTRACT_ID ?? preset.usdcSacContractId,
  };
}
