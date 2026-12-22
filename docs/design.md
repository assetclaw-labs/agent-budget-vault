# Design notes

Draft, December 2026. The vault rules, the post-quantum owner key and recovery below are built
and tested locally (see [vault](../vault/)). Nothing is deployed and nothing is audited.

## Vault rules

- **Per-agent limits:** a cap per payment and per day, an expiry, and a list of allowed tokens.
  The daily cap refills gradually over 24 hours, so a stolen agent key can take at most the
  daily cap at once.
- **Allow lists:** an agent may only call approved contracts and functions (for example a bridge
  router or a private-payout deposit contract) and only pay approved wallets. No arbitrary calls
  and no delegatecall.
- **Refund check:** a bridge deposit names who is refunded if the order fails (Relay's
  `depositErc20` refunds its `depositor`). From factory VERSION 4 the owner can make the vault
  check that argument (`setRefundArgument(target, selector, argument)`): it must be the vault or
  the owner's wallet. Without it, an agent that skips AssetClaw's builds could name itself, and a
  failed order would refund the agent, up to its daily cap. The check can't cover a refund address
  that lives off-chain, such as the signer of a SilentSwap Privacy order, which AssetClaw's backend
  sets to the owner.
- **Timelock on loosening:** raising a cap, adding a wallet or contract, extending an agent,
  changing the recipient root, the guardian, the withdrawal wallet or either owner key waits
  48 hours, and must then be run within 14 days. Anyone can run it once the wait is over. The owner
  or the guardian can cancel it during the wait, except that the guardian can't cancel its own
  replacement. Tightening (pause, revoke, lower a cap, remove a wallet or contract, shorten an
  expiry), unpausing and withdrawals to the preset wallet take effect at once.
- **Pause:** the owner, or an optional guardian that can only pause, stops all agent spending.
- **Withdrawals:** only to the owner's preset wallet.
- **Code hygiene:** no upgrade proxy or admin key on user vaults, reentrancy guards, SafeERC20,
  exact approvals reset to zero after each call, and every signed message bound to the chain id,
  the vault address and a nonce.
- **Launch cap:** until an outside review is done, AssetClaw deploys factories with a launch cap,
  for example $500 per vault. The cap and the stablecoins it counts (up to 8, each counted as $1 a
  token) are fixed in the factory at deploy and copied into each vault it makes. No key can change
  them; after the review a new factory without the cap replaces it. Owners can't turn the cap off.
  A deposit is a plain token transfer the vault can't refuse, so the cap limits what agents can
  use: while a vault holds more than the cap in those stablecoins, `pay` and `execute` stop, and
  the owner withdraws the extra (withdrawals are never blocked). While the cap applies, budgets can
  only use the cap's stablecoins; removing any token from a budget always works. A factory deployed
  with a cap of 0 has no cap. Factories with the cap report `VERSION` 3.

## Post-quantum owner key

Owner actions (withdraw, change rules, add or remove agents) need two signatures: the usual wallet
signature and an ML-DSA-44 signature (NIST FIPS 204), checked on-chain by a verifier behind one interface,
`IPqVerifier`: today the plain-Solidity one in [vault/contracts/pq](../vault/contracts/pq/), and
the Stylus one in [pq-verifier](../pq-verifier/) once Arbitrum reopens Stylus activations.
With the Solidity verifier, the owner's key lives in a "blob" contract deployed once, and the
vault stores the hash of (blob address, blob code hash), so the key can't be swapped. Requiring both means a bug in the new verifier can't be used on its
own, and a future quantum computer that breaks wallet signatures still can't move the money.

Agent spends use ordinary wallet signatures, so a stolen agent key loses at most one day's cap.

Pause and revoking an agent need only the wallet, so an owner can stop spending fast.

The signed message is `keccak256(op, chainid, vault, nonce, keccak256(action))`, signed with the
ML-DSA context string `AssetClaw agent vault v1`, so a signature can't be replayed, moved to another
vault or chain, or reused for a different action.

The key is made in the browser and backed up encrypted by the owner. Either key can replace the
other after a 14-day wait:

- **Lost post-quantum key:** the wallet starts recovery. The post-quantum key or the guardian can
  cancel it.
- **Lost wallet:** a post-quantum signature starts recovery, and anyone can send it. The wallet or
  the guardian can cancel it.

Only one recovery runs at a time. Known limit: someone who steals one key can keep starting
recoveries that the owner has to cancel, but they can't move money or change a rule with one key
alone. Owners should watch for recovery events.

This does not make the chain itself post-quantum: Arbitrum and the token contracts still rely on
today's signatures.

## How private payouts check recipients

A private payout sends one deposit to a privacy bridge, which pays up to 20 wallets. The deposit
transaction doesn't show the recipients, so the check is split in three:

1. **On-chain, always:** the agent's key, its caps, the token and the target. For a private payout
   the only allowed target is the privacy bridge's deposit contract.
2. **Recipient list, kept private:** the owner approves a list of wallets, and the vault stores only
   a salted Merkle root of that list, so no address appears on-chain. Changing it waits 48 hours.
3. **AssetClaw's server:** when it builds a vault payout, it refuses a private order unless every
   recipient is in the owner's list. Each private payout records
   `keccak256(orderId, recipientsRoot)` on-chain, so the owner can check afterwards, with the salts,
   that every payout went to approved wallets.

If AssetClaw's server were compromised, the most that could reach unapproved wallets is one day's
cap, the same bound as a stolen agent key. Public payouts don't rely on the server: the vault only
lets an agent pay wallets on the owner's on-chain list.
