# Design notes

Draft, December 2026. These describe what the vault will enforce; most of it is not built yet.

## Vault rules

- **Per-agent limits:** a cap per payment and per day, an expiry, and a list of allowed tokens.
  The daily cap refills gradually over 24 hours, so a stolen agent key can take at most the
  daily cap at once.
- **Allow lists:** an agent may only call approved contracts and functions (for example a bridge
  router or a private-payout deposit contract) and only pay approved wallets. No arbitrary calls
  and no delegatecall.
- **Timelock on loosening:** raising a cap, adding a wallet or contract, or changing the owner key
  waits 48 hours. Tightening (pause, revoke, lower a cap) takes effect at once.
- **Pause:** the owner, or an optional guardian that can only pause, stops all agent spending.
- **Withdrawals:** only to the owner's preset wallet.
- **Code hygiene:** no upgrade proxy or admin key on user vaults, reentrancy guards, SafeERC20,
  exact approvals reset to zero after each call, and every signed message bound to the chain id,
  the vault address and a nonce.
- **Guarded launch:** a hard deposit cap per vault on mainnet until an outside review is done.

## Post-quantum owner key

Owner actions (withdraw, change rules, add or remove agents) need two signatures: the usual wallet
signature and an ML-DSA-44 signature (NIST FIPS 204), checked on-chain by
[pq-verifier](../pq-verifier/). Requiring both means a bug in the new verifier can't be used on its
own, and a future quantum computer that breaks wallet signatures still can't move the money.

Agent spends use ordinary wallet signatures, so a stolen agent key loses at most one day's cap.

The key is made in the browser and backed up encrypted by the owner. If it is lost, recovery with
the wallet signature alone opens after a 14-day wait, which the post-quantum key can cancel.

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
