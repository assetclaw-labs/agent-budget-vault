# agent-budget-vault

On-chain spending budgets for AI agents, by AssetClaw, built for Arbitrum.

An owner deposits stablecoins into a vault and gives each AI agent a budget: a cap per payment
and per day, an expiry, the tokens and contracts it may use, and the wallets it may pay. The agent
signs with its own key but can only spend inside those limits. Owner actions need both a normal
wallet signature and a post-quantum (ML-DSA-44) signature checked on-chain by a Stylus contract.
AssetClaw never holds keys.

## Status

Work in progress for the Arbitrum Open House São Paulo Buildathon. Nothing is deployed and nothing
here is audited. Do not send real funds to anything built from this repo.

| Part | State |
| --- | --- |
| [pq-verifier](pq-verifier/) | ML-DSA-44 verifier in Stylus (Rust). Built, passes the NIST and browser-library test vectors, 15 KB. Not deployed. |
| [vault](vault/) | Vault and factory in Solidity: agent caps, allow lists, pause, withdrawals, post-quantum owner signature, 48-hour wait on loosening, key recovery. 71 tests pass, including random attack sequences. Not deployed. |
| [agent](agent/) | TypeScript tools and an MCP server so AI agents can check their budget, pay and call routers through the vault. 13 end-to-end tests pass on a local chain. Not deployed. |

## Design

See [docs/design.md](docs/design.md) for the vault's rules, the post-quantum owner key and how
private payouts check recipients, and [docs/security-scan.md](docs/security-scan.md) for the code
scan results.

## Security

Report problems privately through https://github.com/assetclaw-labs/security rather than in a
public issue.

## Licence

MIT, see [LICENSE](LICENSE). The pq-verifier depends on the RustCrypto ml-dsa crate, which is licensed MIT or Apache-2.0.
