# Shared daily budget across chains (factory VERSION 7)

Draft, December 2026. Built and tested locally (see [vault/contracts/shared](../vault/contracts/shared/)
and [vault/test/SharedBudget.t.sol](../vault/test/SharedBudget.t.sol)). Nothing is deployed and
nothing is audited.

## What it does

An owner with vaults on several chains can give them one daily dollar budget between them. Say the
owner has a vault on Arbitrum One and one on Robinhood Chain, each letting an agent spend $400 a
day. Linked with a shared cap of $500, the agent can spend at most $500 a day across both, however
it splits the payments.

The total is kept by a reactive contract on [Reactive Network](https://dev.reactive.network/), the
`SharedBudgetLedger`. It watches a small `SharedBudgetHub` on each vault chain and answers each
request through Reactive's callback proxy on that chain. No server or bot sits in between.

## How a payment goes

1. The owner links each vault with `setSharedBudget(capUsd)`, an owner action like any other
   (wallet plus post-quantum signature), or in the first budget at creation. The vault tells its
   hub, the hub emits `Linked`, and the ledger adds the vault to the owner's group.
2. While linked, `pay` and `execute` stop. The agent calls `requestSharedPay` or
   `requestSharedExecute` instead, with the same arguments. The vault runs all of its own checks
   (agent, expiry, token, caps, allow lists, refund check, launch cap), holds that amount of the
   agent's budget, stores the request and tells its hub, which emits `SpendRequested`.
3. The ledger adds the amount to the group's total for the day if it fits under the shared cap,
   and asks Reactive for a callback to that chain's hub with yes or no.
4. The hub passes the answer to the vault. On a yes the vault checks its rules again (pause, agent,
   recipient, approved call) and makes the payment or call in the same transaction. On a no, or if
   the payment can no longer be made, the agent's budget comes back and the ledger is told.
5. If a call spent less than it asked for (a router that pulled less), the vault gives the rest
   back to the agent's budget and tells the ledger with `SpendSettled`.

`requestSharedExecute` sends the calldata it was given, unchanged. A bridge build from AssetClaw
keeps its integrator fee and referral settings exactly as in `execute`.

## Rules

- **The vault's own limits stay the hard limit.** The ledger can only refuse. A wrong yes, from a
  bug or a compromised ledger, can't take an agent past its vault's own caps, allow lists or pause.
- **The shared cap is the lowest any linked vault sets,** so linking another vault never loosens an
  owner setting.
- **A group is the owner's wallet address** at the time the vault linked. One wallet owns one vault
  per factory, so only that wallet's vaults join its group.
- **Totals start again at 00:00 UTC** on Reactive Network's clock. Each vault's own cap keeps its
  24-hour refill as before.
- **Linking and lowering the cap take effect at once; raising it and unlinking wait 48 hours,**
  like every other loosening change, and the owner or guardian can cancel them.
- **If Reactive stops answering, nothing is overspent.** Requests wait. After one hour
  (`SHARED_TIMEOUT`) anyone can give a request up with `expireSharedSpend`, which returns the
  agent's budget and tells the ledger. The owner can always withdraw or pause. To spend without
  the ledger, the owner unlinks, which waits 48 hours.
- **Each request counts once.** Logs can arrive late, twice or out of order. The ledger tracks each
  request by (chain, vault, id): a duplicate is ignored, and a request its vault gave up before the
  ledger saw it is never approved.
- **Only dollar stablecoins count,** one dollar per whole token, from a list fixed in the factory
  (up to 8). Other tokens can't be spent while linked.

## Who can do what

| Contract | Who | Can |
| --- | --- | --- |
| `SharedAgentBudgetVault.sharedDecision` | the hub only | answer a pending request |
| `SharedBudgetHub.decide` | that chain's Reactive callback proxy, for callbacks the ledger asked for | pass an answer to one of its factory's vaults |
| `SharedBudgetHub.link/request/settle/release` | vaults from its factory | emit the events the ledger reads |
| `SharedBudgetHub.bindFactory` | the hub's deployer, once | bind the factory made for it |
| `SharedBudgetLedger.react` | Reactive's system contract | feed it logs from the watched hubs |
| `SharedBudgetLedger.addHub` | the ledger's deployer, until `lock()` | watch one hub per chain |

The hub holds no tokens. It keeps the chain's gas token to pay Reactive for callbacks, and anyone
can top it up. The ledger keeps REACT to pay for its reactive transactions.

## Known limits

- **Contract wallets as owners.** A group is keyed by the owner address. A smart-contract wallet
  can have the same address on two chains with different owners. Someone holding that address on
  another chain could join the group and use up or lower its shared cap, which makes payments
  wait or get refused but can't move any money. Owners should link only from a wallet they
  control on every chain.
- **Day boundary.** A refund for a request counted yesterday doesn't change today's total.
- **Ledger set-up key.** Until `lock()`, the deployer can add a hub for a chain that has none. It
  can't remove one or change any total. Lock it once each chain's hub is added.
- **Groups of 8.** A ninth linked vault in one group is refused.
- **Callback gas.** The ledger gives every answer the same gas (set at deploy, 2,000,000 in the
  tests), enough for a bridge deposit. If a call needs more, it fails, the request is given back,
  and the agent can try again with a cheaper route or unlink.

## Networks

Reactive's callback proxies, from [Origins & Destinations](https://dev.reactive.network/origins-and-destinations).
Mainnets and testnets can't be mixed.

| Network | Chain id | Callback proxy |
| --- | --- | --- |
| Base Sepolia | 84532 | `0x476F44b11F5C942c58f4c8E3d0300E5710743585` |
| Ethereum Sepolia | 11155111 | `0xAa14d9Cd0f788Ca23d11805986C1d8bd035D23b4` |
| Reactive Lasna (ledger, testnet) | 5318007 | system contract `0x8888888888888888888888888888888888888888` |
| Arbitrum One | 42161 | `0xaee8d2deBaB5bE353bfec167C58a549923892e11` |
| Robinhood Chain | 4663 | `0x476F44b11F5C942c58f4c8E3d0300E5710743585` |
| Reactive Mainnet (ledger) | 1597 | system contract `0x8888888888888888888888888888888888888888` |

Reactive doesn't list Arbitrum Sepolia or Robinhood's testnet yet, so the testnet demo runs on Base
Sepolia and Ethereum Sepolia. On mainnet, both Arbitrum chains AssetClaw uses are supported.

## Deploy order (not done yet)

1. `SharedBudgetLedger(callbackGasLimit)` on Reactive (Lasna for the demo), funded with REACT.
   Reactive's Builder Rewards count a reactive contract as new only if it is first deployed in the
   month of the entry, so the demo ledger goes out in January.
2. On each vault chain: `SharedBudgetHub(callbackProxy, ledger)`, funded with a little of the
   chain's gas token; then `SharedBudgetVaultFactory(verifier, launchCap, launchTokens, hub,
   sharedTokens)`; then `hub.bindFactory(factory)`.
3. On Reactive: `ledger.addHub(chainId, hub)` for each chain, then `ledger.lock()`.
4. AssetClaw's backend and the Agent budget page accept the new factory next to the current ones.

Each deploy uses a key and test or real gas, so each one waits for the owner's go-ahead.

## Testnet demo (January)

Two workflows, both started by hand from GitHub's Actions tab:

1. **Deploy the shared budget (test networks)** runs `agent/scripts/deploy-shared.ts`: the ledger
   on Lasna, then on Base Sepolia and Ethereum Sepolia the verifier, a worthless test dollar token
   (tUSD), the hub and the VERSION 7 factory, then `addHub` for both and `lock`. It checks each
   RPC's chain id and the wallet's balance on all three networks before sending anything, and it
   refuses to deploy the ledger before Jan 1, 2027 unless told to. It uses the test-only wallet in
   the `SEPOLIA_DEPLOYER_KEY` secret, which needs free test ETH on both Sepolias and lREACT on
   Lasna (Reactive's faucet gives 100 lREACT per Sepolia ETH). Save the JSON from its artifact as
   `deployments/shared-testnet.json`.
2. **Shared budget demo** runs `agent/scripts/shared-demo.ts`. The test wallet owns one demo vault
   on each Sepolia, linked under a $500 shared cap, and each vault alone would allow the whole $500.
   Each round, the agent asks both vaults at the same moment for 60% of what is left of today's
   shared budget: either request fits alone, both together don't, so the ledger must approve
   exactly one. The run's summary lists every request and answer transaction and the time between
   them. About ten rounds fit in one day's budget.

The demo vaults' post-quantum key is a placeholder no one can sign for, since the demo never needs
an owner action; the wallet alone can still pause them. Reactive's Builder Rewards entry also asks
for a message signed by the deployer wallet and a payout address, which are the owner's to give.

## Agent tools

`agent/src/shared.ts` has `sharedPay`, `sharedCall` and `waitForSharedAnswer`. The MCP server's
`vault_pay`, `vault_call` and `vault_call_from_build` use them automatically when the vault is
linked, and wait up to 90 seconds for the answer; `vault_shared_request` checks a request later.

## Late answers (VERSION 7)

A yes from the ledger is spent only if it reaches the vault within `SHARED_TIMEOUT` (one hour)
of the request. A later yes is given back to the agent's budget and released on the ledger, the
same as a request given up after the timeout. Without this, a stalled callback queue could hold
several days of approvals while the agent's own cap refilled, and then let them all land at once
(the Dec 25 audit showed $2,000 paid in one go against a $600 daily cap).

## Giving budget back (VERSION 7)

When a request is refused, fails, is given up after the timeout or answered too late, the vault
gives back the budget it held, less what the agent's daily cap has refilled since the request.
The cap refills continuously, so a hold that waited a day has already come back through the
refill. Before this, a request held for days gave its whole amount back, so after unlinking an
agent could pay directly and expire stale requests in turn, and spend $2,000 in one block against
a $600 daily cap (Dec 25 audit, second round).

The refill is worked out at the higher of the agent's cap when the request was made (saved with
the request) and its cap now. Otherwise an owner who lowered the cap while requests waited, then
unlinked, gave the agent more back: $120 in one block against a lowered $60 cap (third round).
