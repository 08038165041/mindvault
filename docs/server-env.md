# Server Environment Variables

All server variables are validated at startup by Zod in [`server/src/config.ts`](../server/src/config.ts) (with network defaults applied from `STELLAR_NETWORK` via `@mindvault/registry-client`).

For the complete authoritative table covering **every** server, web, MCP, and deployment variable — including required/optional status, defaults, sensitivity/redaction classification, and testnet vs mainnet notes — see **[Unified Environment Variable Matrix](environment-variables.md#server)**.

## Quick Local Setup

```bash
cp server/.env.example server/.env
```

Fill in the required secrets (`PAY_TO`, `AGENT_SECRET_KEY`, `REGISTRY_SECRET_KEY`, `VAULT_REGISTRY_CONTRACT_ID`, `REGISTRY_CONTRACT_ID`, `OPENROUTER_API_KEY`, `DATABASE_URL`, `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`), then verify startup with `pnpm --filter @mindvault/server dev` or `GET /health/ready`.

## Mainnet Values

Set `STELLAR_NETWORK=mainnet` (or override each variable consistently). Required mainnet settings:

| Variable                     | Mainnet Value                                              |
| ---------------------------- | ---------------------------------------------------------- |
| `STELLAR_NETWORK`            | `mainnet`                                                  |
| `NETWORK`                    | `stellar:pubnet`                                           |
| `SOROBAN_RPC_URL`            | `https://soroban.stellar.org`                              |
| `USDC_CONTRACT_ID`           | `CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75` |
| `VAULT_REGISTRY_CONTRACT_ID` | Your deployed mainnet `vault-registry` contract ID         |
| `REGISTRY_CONTRACT_ID`       | Same as `VAULT_REGISTRY_CONTRACT_ID`                       |

Startup validation (`validateNetworkConfig`) rejects mixed settings (for example, `STELLAR_NETWORK=testnet` paired with a mainnet Soroban RPC URL or USDC SAC). See [`mainnet-deployment-checklist.md`](mainnet-deployment-checklist.md) for the full mainnet launch sequence.
