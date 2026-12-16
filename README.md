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

## Deploy to the test network

A GitHub workflow deploys the post-quantum verifier and the vault factory to the Arbitrum
Sepolia test network, then checks them on-chain. It refuses to run on any other network, and
you can start it from a phone.

1. **Make a test-only wallet.** Create a new account in your wallet app and use it for nothing
   else. Never use a wallet that holds real money.
2. **Add free test ETH.** Send about 0.05 Arbitrum Sepolia ETH to that wallet from a faucet.
   The run stops early with a clear message if the wallet has less than 0.01.
3. **Save its key as a secret.** On github.com, open this repo, then Settings, Secrets and
   variables, Actions, and New repository secret. Name it `SEPOLIA_DEPLOYER_KEY` and paste the
   test wallet's private key. GitHub hides it from everyone, including logs. Never paste a key
   into a chat or an issue. In the GitHub phone app, open the repo in the browser instead, since
   the app doesn't show Settings.
4. **Run it.** Open Actions, then "Deploy to Arbitrum Sepolia (test network)", then Run
   workflow. It runs the tests first and takes about 15 minutes. The run's summary page lists
   the addresses and the on-chain checks.

The run checks that the verifier answers ML-DSA-44 test vectors correctly, makes a throwaway
vault owned by the test wallet, sends one owner action signed with a real ML-DSA-44 key, and
checks that a broken signature is refused. You can delete the secret afterwards.

If a verifier is already deployed, put its address in the "verifier_address" box when you tap
Run workflow; the run then skips the Rust build and reuses it.

Note: Arbitrum's Security Council paused new Stylus activations on Arbitrum One and Nova on
2 October 2026, and Arbitrum Sepolia reports them paused too. The run checks this first and
stops before sending anything if activations are still paused. Contracts activated before the
pause keep working.

## Security

Report problems privately through https://github.com/assetclaw-labs/security rather than in a
public issue.

## Licence

MIT, see [LICENSE](LICENSE). The pq-verifier depends on the RustCrypto ml-dsa crate, which is licensed MIT or Apache-2.0.
