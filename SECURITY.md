# Security

## Reporting a problem

Please report anything that could put funds or keys at risk privately, through
https://github.com/assetclaw-labs/security, not in a public issue or pull request. Tell us what you
found, how to reproduce it and which commit or deployment it affects. We will answer, fix what
needs fixing and credit you if you want.

## Status

- **Not audited.** No outside firm has reviewed this code yet.
- **Live on mainnet with a launch cap.** Factories are deployed on Arbitrum One and Robinhood
  Chain, with a $500 launch cap per vault, as well as on Arbitrum Sepolia, Robinhood Chain testnet
  and BNB Smart Chain testnet. Addresses are in [deployments/](deployments/) and the README.
- **Keep real deposits small** until an outside review is done. The launch cap stops agents from
  spending while a vault holds more than the cap.

## Revoking an agent on vaults from factories before VERSION 6

On vaults made by factories before VERSION 6 (everything on mainnet today), a change for an agent
that was already waiting when the agent was revoked still runs after its 48 hours. A waiting
extension (`setAgent`) would make the revoked agent active again, and it would spend again under
its old limits. A waiting limit raise (`setTokenLimit`) would apply too.

**When you revoke an agent on such a vault, also cancel every waiting change for that agent**
("Changes waiting" on the Agent budget page, or `cancelQueued` with the owner's wallet or the
guardian). The Agent budget page now does this for you when you revoke there. Vaults from
VERSION 6 factories refuse such changes on-chain (`AgentRevokedSinceQueued`): only a change queued
after the revoke can bring the agent back.

## What the vault protects

An owner gives AI agents a budget in a vault. The vault must keep these promises whatever an agent,
a server or a caller does:

| Promise | How |
| --- | --- |
| An agent spends only inside its limits | Cap per payment, a daily cap that refills over 24 hours, an expiry and a token list, checked on-chain in `pay` and `execute`. |
| Money only goes to approved places | `pay` only reaches wallets on the owner's list; `execute` only calls approved contract and function pairs, with an exact approval that is reset to zero after the call. No delegatecall, no sending ETH. For a private payout the vault checks the agent, caps and the approved deposit contract; the final recipients are checked against the owner's list by AssetClaw's server (see the threat model). |
| Loosening a rule takes 48 hours | Raising a cap, adding a wallet or contract, extending an agent, and changing the guardian, withdrawal wallet, recipient root or either owner key are queued for 48 hours, then must run within 14 days. The owner or guardian can cancel during the wait. The one exception is the first budget: in the transaction that creates the vault, `createVaultWithSetup` can add agents, limits, wallets, contract calls and a recipient root at once. Only the factory can call `initialSetup`, only once, and it can't touch the owner, keys, guardian, withdrawal wallet or money. Every change after creation waits 48 hours as before. |
| Tightening is instant | Pause, revoking an agent, lowering a cap, removing a wallet or contract and withdrawing to the preset wallet take effect at once. |
| The owner can stop spending fast | The owner's wallet, or a guardian that can only pause and cancel, can pause with one transaction and no post-quantum signature. |
| Withdrawals go to one place | Only to the owner's preset withdrawal wallet, which itself takes 48 hours to change. |
| Owner actions need two keys | A normal wallet signature and an ML-DSA-44 (FIPS 204) signature verified on-chain. Each signed message is bound to the chain id, the vault, a nonce and the exact action. |
| A lost key can be replaced | Either owner key can replace the other after 14 days; the other key or the guardian can cancel. |
| Little is at risk before an outside review | Factories deployed with a launch cap (for example $500) stop agents from spending while a vault holds more than the cap in the cap's stablecoins, and only those stablecoins can be budgeted. The cap is fixed in the factory and each vault; no key can change or lift it. Withdrawals still work. |

There is no upgrade proxy and no admin key on user vaults. AssetClaw never holds the owner's keys.

## Threat model

| If this is lost or attacked | The most it can do |
| --- | --- |
| **An agent's key** (or the machine running the agent or MCP server) | Spend up to that agent's daily cap, in approved tokens, to approved wallets and contracts, until the owner pauses or revokes it. It can't change any rule. |
| **AssetClaw's server** | For private payouts, the server checks recipients off-chain, so at most one day's cap of an agent could reach unapproved wallets. Each private payout records `keccak256(orderId, recipientsRoot)` on-chain so the owner can check it afterwards. Public payouts don't depend on the server. |
| **The owner's wallet key alone** | Pause, revoke agents and start a 14-day recovery of the post-quantum key, which the post-quantum key or guardian can cancel. It can't withdraw or loosen a rule. |
| **The owner's post-quantum key alone** | Start a 14-day wallet recovery, which the wallet or guardian can cancel. It can't move money or change a rule. |
| **The guardian** | Pause, and cancel queued changes or recoveries. A rogue guardian could keep re-pausing and cancelling for the 48 hours it takes the owner to replace it. It can't move money, unpause or cancel its own replacement. |
| **A bug in the post-quantum verifier** | Not enough on its own: every owner action also needs the wallet signature. Wycheproof and NIST test cases guard against such bugs (see below). |
| **A future quantum computer** | It could forge the wallet signature, but not the ML-DSA-44 one, so it still couldn't move money or change rules. |

Known limits:

- Someone holding one owner key can keep starting recoveries that the owner has to cancel. They
  still can't move money. Owners should watch for `RecoveryStarted` events.
- A cancelled queued change is gone; the owner has to sign it again.
- The vault stores only a hash of the owner's post-quantum key, so it can't refuse a degenerate
  key (one anyone can sign for, such as all zeros) on-chain. The owner tools in
  `agent/src/pqblob.ts` refuse them when they make and register the key. An owner who registers a
  key some other way loses the post-quantum second factor and is left with the wallet alone.
- `available()` can read a stale value while an `execute` call is in progress. Nothing on-chain
  relies on it.
- Anyone can send a capped vault enough of a launch stablecoin to push it over the cap, which
  stops its agents until the owner withdraws the extra. This costs the sender the tokens, which go
  to the owner, and puts no money at risk. Tokens the cap doesn't count, such as WETH, don't stop
  agents, but agents can't use them while the cap applies; the owner can withdraw them.
- The Agent budget page (`web/`) keeps the key's backup in the browser's storage, encrypted with
  the owner's password (scrypt, then AES-256-GCM). While the key is open, its seed sits in the
  page's memory, so a malicious browser extension or a compromised wallet browser could read it.
  That alone still can't move money without the owner's wallet. The page also warns on every
  waiting recovery.
- The backup file holds the blob's address for each chain, outside the encryption. The page checks
  that address's code before use, so a changed address makes the key fail and leaks nothing.

### Shared budget (factory VERSION 7, not deployed)

| If this is lost or attacked | The most it can do |
| --- | --- |
| **The SharedBudgetLedger on Reactive Network** (a bug, or Reactive itself) | Answer yes when it should say no, which still can't take any agent past its own vault's caps, allow lists or pause; or stop answering, which makes linked vaults wait. After an hour anyone can give a request up and its budget comes back, and a yes that arrives more than an hour after the request is given back instead of spent, so answers held up during an outage can't land all at once; and budget given back for a request is only what hasn't refilled since it was made, so stale requests can't become fresh budget (factory VERSION 7). |
| **A chain's SharedBudgetHub** | Nothing beyond the ledger's power: it holds no tokens, only its factory's vaults can report to it, and only Reactive's proxy, for the ledger, can answer through it. |
| **The ledger's deployer key** | Until `lock()`, add a hub for a chain that has none. It can't change a total or remove a hub. |
| **An owner address held by someone else on another chain** (possible for smart-contract wallets) | Join that owner's group there and use up or lower the shared cap, so payments wait or are refused. No money moves. |

See [docs/shared-budget.md](docs/shared-budget.md).

## Out of scope

- Arbitrum, Robinhood Chain, BNB Smart Chain and their sequencers, bridges and signatures. The
  chains themselves are not post-quantum.
- Token contracts, including fee-on-transfer or rebasing tokens, which the vault isn't built for.
- Contracts the owner approves for agents to call, such as bridge routers.
- The vendored ML-DSA-44 Solidity verifier from Fireblocks Labs in
  [vault/contracts/pq](vault/contracts/pq/) is in scope for our tests, but it is unaudited upstream
  code; we keep it close to upstream so changes are easy to compare.

## How the code is checked

Every push to `main` and every pull request runs [CI](.github/workflows/ci.yml):

| Check | What it covers |
| --- | --- |
| Vault tests (Hardhat, Solidity) | Unit tests of every rule, plus invariant tests that run random sequences of agent, owner, guardian and attacker calls and check six rules after each step: no attack works, spending never beats the refilling cap, caps never go up without the wait, owner settings never change without both keys, money only reaches approved places, and no approval is left behind. |
| Medusa fuzzing | Trail of Bits' Medusa fuzzer runs the same six rules for five minutes on each commit, with its own call sequences, including the owner revoking the agent and anyone running a waiting extension afterwards (a revoked agent must never come back that way). It catches planted bugs such as a skipped recipient check or a doubled daily cap. A second target fuzzes the shared-budget vault: requests, the ledger's answers, expiries, lowering the cap and unlinking, with three rules (giving up stale requests never pays past the daily cap in one block, spending never beats the refilling cap, money only reaches the approved recipient). |
| ML-DSA-44 test cases | Both verifiers (Solidity and Stylus Rust) must give the right answer on 15 NIST cases, 129 cases from a browser library, and all 180 cases of Google's Wycheproof ML-DSA-44 verification set, including bad lengths, wrong contexts and changed bytes. Wycheproof's zero-key cases verify by design, so a test checks that the owner tools refuse to register those keys (an off-chain check, see Known limits). |
| Agent tests | End-to-end tests of the TypeScript tools and MCP server on a local chain. |
| Slither | Static analysis of the vault, its factory and the shared-budget contracts (`contracts/shared/`). CI fails on any new High or Medium finding that isn't in the reviewed list, [docs/slither-reviewed.json](docs/slither-reviewed.json). Each reviewed finding is explained in [docs/security-scan.md](docs/security-scan.md). |

Passing these checks is not an audit.
