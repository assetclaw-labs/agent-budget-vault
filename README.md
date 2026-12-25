# agent-budget-vault

On-chain spending budgets for AI agents, by AssetClaw, built for Arbitrum.

An owner deposits stablecoins into a vault and gives each AI agent a budget: a cap per payment
and per day, an expiry, the tokens and contracts it may use, and the wallets it may pay. The agent
signs with its own key but can only spend inside those limits. Owner actions need both a normal
wallet signature and a post-quantum (ML-DSA-44) signature checked on-chain by a Solidity
verifier. AssetClaw never holds keys.

## Status

Work in progress for the Arbitrum Open House São Paulo Buildathon. Live on Arbitrum One and
Robinhood Chain with a $500 launch cap per vault (see "Live on mainnet" below), and on Arbitrum
Sepolia, Robinhood Chain testnet and BNB Smart Chain testnet. Addresses are in
[deployments/](deployments/).
Nothing here is audited yet, so keep real deposits small. See [SECURITY.md](SECURITY.md), including
what to do when you revoke an agent on a vault from a factory before VERSION 6.

| Part | State |
| --- | --- |
| [vault/contracts/pq](vault/contracts/pq/) | ML-DSA-44 verifier in plain Solidity, from Fireblocks Labs (MIT, unaudited), with context-string support added. Passes all 15 NIST, 129 browser-library and 180 Wycheproof test cases on a local chain. An owner action with it cost 1,451,996 gas on Arbitrum Sepolia. This is the one the deploy uses. |
| [pq-verifier](pq-verifier/) | ML-DSA-44 verifier in Stylus (Rust): cheaper, passes the same test cases, 15 KB. Waiting: Arbitrum paused new Stylus contracts on 2 October 2026. |
| [vault](vault/) | Vault and factory in Solidity: agent caps, allow lists, pause, withdrawals, post-quantum owner signature, 48-hour wait on loosening, an optional first budget that works from creation, key recovery. 76 tests pass, including random attack sequences, and the Medusa fuzzer checks the same six safety rules. Deployed on Arbitrum Sepolia, Robinhood Chain testnet and BNB Chain testnet. |
| [vault/contracts/shared](vault/contracts/shared/) | Shared daily budget across chains (factory VERSION 5): an owner links vaults on several chains under one dollar cap a day, kept by a reactive contract on Reactive Network that answers each request through a small hub on each chain. Each vault's own caps stay the hard limit, so the ledger can only refuse more. 26 tests pass, including a random fuzz test that the total never passes the cap. Not deployed. See [docs/shared-budget.md](docs/shared-budget.md). |
| [agent](agent/) | TypeScript tools and an MCP server so AI agents can check their budget, pay and call routers through the vault, plus owner tools that register the post-quantum key. 27 end-to-end tests pass on a local chain, and an agent run workflow tries it on a test network. |
| [web](web/) | The Agent budget page for owners: makes the post-quantum key in the browser with an encrypted backup, creates the vault, gives agents budgets (the first one can work at once), shows spending, pauses with one tap, and recovers a lost key or wallet. 17 tests and an 18-step browser run against a local chain pass in CI. Published on GitHub Pages. |

## Design

See [docs/design.md](docs/design.md) for the vault's rules, the post-quantum owner key and how
private payouts check recipients, [docs/security-scan.md](docs/security-scan.md) for the code
scan results, and [SECURITY.md](SECURITY.md) for the threat model and what each check covers. Every
push runs the tests, Slither, five minutes of Medusa fuzzing and a browser run of the Agent budget page ([ci.yml](.github/workflows/ci.yml)).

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
   workflow. It runs the tests first and takes a few minutes. The run's summary page lists
   the addresses and the on-chain checks.

The run checks that the verifier answers ML-DSA-44 test vectors correctly, makes a throwaway
vault owned by the test wallet, sends one owner action signed with a real ML-DSA-44 key, and
checks that a broken signature is refused. You can delete the secret afterwards.

If an earlier run already deployed the verifier, put its address (the "Post-quantum verifier"
row in that run's summary) in the "verifier_address" box when you tap Run workflow, and the run
reuses it.

The factory gets a launch cap from the "launch_cap" (whole dollars) and "launch_tokens"
(comma-separated stablecoins) boxes. On Arbitrum Sepolia and Robinhood's test network they default
to $500 in tUSD; on BNB's test network to no cap. The cap is fixed in the factory for good, so
check both boxes before you run it. See [docs/design.md](docs/design.md#vault-rules).

The workflow deploys the Solidity verifier. Arbitrum's Security Council paused new Stylus
activations on Arbitrum One and Nova on 2 October 2026, and Arbitrum Sepolia reports them paused
too, so the Stylus verifier in [pq-verifier](pq-verifier/) waits until they reopen. The vault
works with either, through the same interface.

## Deploy to BNB Chain's test network

A second workflow deploys the same verifier and vault factory to BNB Smart Chain testnet
(chain 97) and runs the same on-chain checks. It is free, because test BNB (tBNB) has no value.

1. **Make a test-only wallet.** A new account, used for nothing else. It can be the same one as
   for Arbitrum Sepolia, since neither holds real money.
2. **Add free tBNB.** Get about 0.05 tBNB from BNB Chain's testnet faucet, or from its official
   Telegram faucet bot, which gives 0.3 tBNB a day. A full run uses about 31 million gas, so
   the amount needed depends on the gas price that day. The run reads it first and, if the
   wallet has too little, stops before sending anything and says exactly how much it needs.
3. **Save its key as a secret.** In Settings, Secrets and variables, Actions, add a repository
   secret named `BSC_TESTNET_DEPLOYER_KEY` with the test wallet's private key.
4. **Run it.** Open Actions, then "Deploy to BNB Chain testnet", then Run workflow. The summary
   page lists the addresses with links to testnet.bscscan.com.

The "verifier_address" box works the same way as above, for reusing a verifier deployed on BNB
Chain testnet by an earlier run.

## Deploy to Robinhood Chain's test network

Robinhood Chain is an Arbitrum chain, and the Buildathon keeps at least one top prize for a
project on it. A third workflow deploys the same verifier and vault factory to its test network
(chain 46630) and runs the same on-chain checks. It is free, because its test ETH has no value.

1. **Use the same test wallet.** It reads the `SEPOLIA_DEPLOYER_KEY` secret, so there is no new
   secret to add.
2. **Add free test ETH on Robinhood Chain** to that wallet's address from Robinhood Chain's
   testnet faucet. The run works out the least it needs from today's gas price (about 32M gas
   plus 30%) and stops early with the exact amount if the wallet is short.
3. **Run it.** Open Actions, then "Deploy to Robinhood Chain testnet", then Run workflow. The
   summary page lists the addresses with links to Robinhood Chain's test explorer.

The "Agent run" workflow works there too: pick network `robinhood-testnet`. It finds the factory
in [deployments/robinhood-testnet.json](deployments/robinhood-testnet.json).

## Deploy to mainnet

A separate workflow, "Deploy to mainnet (real ETH or BNB)", deploys the same verifier and a factory
with AssetClaw's launch cap to Arbitrum One (chain 42161), Robinhood Chain (chain 4663) or BNB Chain
(chain 56). It spends real ETH, or real BNB on BNB Chain, so it has its own guards:

- It runs only when you type `deploy to mainnet` in its confirm box.
- It uses its own secret, `MAINNET_DEPLOYER_KEY`: the key of a new wallet made only for deploying.
  That wallet gets no special power over the factory or any vault, so it needs only enough ETH
  (BNB on BNB Chain) for gas. The run works out the least it needs (about 32M gas at today's price, plus 30%) and
  stops early if the wallet is short.
- A launch cap is required, at most $100,000, and is fixed in the factory for good.
- Its stablecoins must be ones listed in [networks.ts](agent/scripts/networks.ts): USDC, USDT0 and USDG
  on Arbitrum One, USDG on Robinhood Chain, USDT on BNB Chain. Leave launch_tokens blank to use all of them. Before
  sending anything, the run checks each one's symbol and decimals on-chain.
- The Agent run can't reach these networks; it stays on the test networks. The Volume report
  reads them too, and only reads.

The run's summary lists the addresses with links to Arbiscan, Robinhood Chain's explorer or BscScan.

### Live on mainnet

First deployed on Dec 17, 2026, with a $500 launch cap. On Dec 22 a VERSION 4 factory with the
refund check replaced it on both networks. On Dec 23 Arbitrum One got another VERSION 4 factory whose vaults also take USDG. On Dec 25 a VERSION 6 factory replaced it on both networks: its vaults keep a revoked agent revoked, even if a change for it was already waiting. Vaults from the older factories keep working, and the page
still finds them so owners can withdraw. On those older vaults, cancel an agent's waiting changes when you revoke it (the page does this for you; see SECURITY.md). The contracts haven't had an outside review yet. The page
offers both networks, marked "real money".

| | Arbitrum One | Robinhood Chain |
|---|---|---|
| Vault factory (VERSION 6) | [0x26F7ddF031B610F9fa45eC8723131744291D72dC](https://arbiscan.io/address/0x26F7ddF031B610F9fa45eC8723131744291D72dC) | [0x591b7af658A2e0daF55B0535335d4f73D951562c](https://robinhoodchain.blockscout.com/address/0x591b7af658A2e0daF55B0535335d4f73D951562c) |
| Older factory (VERSION 4) | [0x591b7af658A2e0daF55B0535335d4f73D951562c](https://arbiscan.io/address/0x591b7af658A2e0daF55B0535335d4f73D951562c) | [0x1BCEF49e644bA40bB45cDc7fEd0Dc06E1FD1c759](https://robinhoodchain.blockscout.com/address/0x1BCEF49e644bA40bB45cDc7fEd0Dc06E1FD1c759) |
| Older factory (VERSION 4, no USDG) | [0x933931bca66000d04A83514b3884C208287B57f9](https://arbiscan.io/address/0x933931bca66000d04A83514b3884C208287B57f9) | |
| Older factory (VERSION 3) | [0x42E8371CEc47560550724Ba9b1f9DA90FE2052e8](https://arbiscan.io/address/0x42E8371CEc47560550724Ba9b1f9DA90FE2052e8) | [0x42E8371CEc47560550724Ba9b1f9DA90FE2052e8](https://robinhoodchain.blockscout.com/address/0x42E8371CEc47560550724Ba9b1f9DA90FE2052e8) |
| Post-quantum verifier | [0xa9EE153c45ae6dfcFFc3E8c655933B8fbFac96EE](https://arbiscan.io/address/0xa9EE153c45ae6dfcFFc3E8c655933B8fbFac96EE) | [0xa9EE153c45ae6dfcFFc3E8c655933B8fbFac96EE](https://robinhoodchain.blockscout.com/address/0xa9EE153c45ae6dfcFFc3E8c655933B8fbFac96EE) |
| Launch tokens | USDC, USDT0, USDG | USDG |

All addresses are in [deployments/arbitrum-one.json](deployments/arbitrum-one.json) and
[deployments/robinhood.json](deployments/robinhood.json).

## Agent run on a test network

The "Agent run" workflow puts a test AI agent to work against a real vault on a test network. The
agent is a script that uses the same tools the MCP server gives an AI agent. It spends a test token
(tUSD) that has no value, and only free test coins for gas, from the same wallet secret as the
deploy.

With a factory deployed from this version (`VERSION` 2), one run does it all: the vault is created
with its first budget already in place (add the agent, cap it at 50 tUSD a payment and 100 tUSD a
day, approve three wallets), the agent pays two approved wallets 40 tUSD each, and the vault refuses
the same four bad payments as below.

With an older factory it takes two runs, 48 hours apart, because that vault makes every new agent
wait 48 hours:

1. **Run 1.** Open Actions, then "Agent run", then Run workflow, with network `arbitrum-sepolia`.
   It makes the test token and a vault holding 1000 tUSD, and the owner signs five changes with the
   post-quantum key: add the agent, cap it at 50 tUSD a payment and 100 tUSD a day, and approve
   three wallets. The summary says when run 2 can start.
2. **Run 2**, any time from 48 hours to 16 days later. It applies the five changes, the agent pays
   two approved wallets 40 tUSD each, and then it tries four payments the vault must refuse: over
   the daily cap, to a wallet the owner never approved, over the per-payment cap, and from a wallet
   that isn't the agent. The summary lists each payment and each refusal with links.

Later runs spend again as the daily budget refills. Leave "owner_label" as `v1`; a new label starts
over with a new vault. On each network it finds the factory in deployments/, so the factory box can stay empty.

## Agent budget page

[web/](web/) is a page where an owner does everything above without a terminal: make the
post-quantum key, save its encrypted backup, create the vault, optionally with an agent's first budget that works at once, add agents with
their limits and approved wallets, run the changes after 48 hours, watch what agents spend, pause with one tap,
and recover a lost key or wallet. On a phone, open it in a wallet app's browser. It's published
at https://assetclaw-labs.github.io/agent-budget-vault/ by the "Publish page" workflow
([pages.yml](.github/workflows/pages.yml)), on the test networks and on Arbitrum One and Robinhood
Chain with the $500 launch cap. See
[web/README.md](web/README.md) to run it yourself.

## Volume report

The "Volume report" workflow totals what AI agents spent through the vaults on each test network,
per token and UTC day, from the vaults' own `AgentPaid` and `AgentCalled` events. It covers
Arbitrum Sepolia and Robinhood Chain testnet; BNB Chain testnet's public RPC refuses the log reads. It runs every
day at 06:00 UTC, needs no secret and sends nothing. The totals are on the run's summary page,
and every payment with its transaction is in the run's "volume" file.

Each payment is counted once, on the chain where it left the vault. A bridge or private payout
that lands on another chain isn't counted again, and every row carries its transaction hash so a
combined dashboard can drop duplicates. Payments the vault refuses leave nothing on-chain; the
Agent run summary lists those.

## Security

Report problems privately through https://github.com/assetclaw-labs/security rather than in a
public issue. [SECURITY.md](SECURITY.md) has the threat model.

## Licence

MIT, see [LICENSE](LICENSE). The pq-verifier depends on the RustCrypto ml-dsa crate, which is licensed MIT or Apache-2.0.
