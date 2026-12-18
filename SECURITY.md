# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in MindVault (smart contract, x402 API server, web frontend, or MCP server), please report it responsibly:

- **Do not** publish working exploit code or leaked credentials in a public issue or pull request.
- Open a private security advisory in GitHub (**Security → Advisories → Report a vulnerability**) or contact the repository maintainers directly with:
  - A description of the affected component (`contract/`, `server/`, `web/`, `mcp/`, or `packages/registry-client/`)
  - Steps to reproduce or proof-of-concept details
  - Potential impact and any suggested mitigation

Maintainers will acknowledge reports and coordinate remediation before public disclosure.

## Security Architecture & Threat Model

For a detailed analysis of trust boundaries, key-compromise blast radius, STRIDE threats across all four MindVault subsystems, and supply-chain controls, see:

- **[End-to-End Security Threat Model](docs/security-threat-model.md)**
- **[Architecture Overview](docs/architecture.md)**
- **[Request Signatures](docs/request-signature.md)** — optional HMAC-SHA256 replay protection for publisher mutations
- **[Admin Recovery Target Rules](docs/admin-recovery-target-rules.md)** — dual-key bootstrap and admin recovery invariants
- **[MCP Provenance](docs/mcp-provenance.md)** — build provenance specification for `@mindvault/mcp`

## Operational Security Rules

- **Never commit secrets.** Only `*.env.example` placeholder templates belong in git; `.github/workflows/secret-scanning.yml` and `.gitleaks.toml` enforce secret scanning across pushes and pull requests.
- **Verify network configuration before signing.** Testnet and mainnet deployments are separated by contract `NetworkId`, RPC endpoints, and MCP mainnet guardrails (`MINDVAULT_ALLOW_MAINNET`, `MINDVAULT_CONFIRM_PAID_OPERATIONS`, `MINDVAULT_MAX_AUTO_PAY_USDC`).
- **Verify release artifacts.** Tagged releases publish CycloneDX SBOMs, contract WASM SHA-256 checksums, and OIDC-signed build provenance attestations verifiable with `gh attestation verify`.
