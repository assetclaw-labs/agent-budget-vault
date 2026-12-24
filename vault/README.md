# Vault contracts (Solidity)

`AgentBudgetVault` holds an owner's stablecoins and lets AI agents spend them only inside the
limits the owner set. `AgentBudgetVaultFactory` makes one vault per owner at a predictable address.

Status: week 4 build. Tested locally only. Nothing is deployed. Unaudited.

## What the vault enforces

- **Agents:** each agent key has an expiry and can be revoked at once.
- **Per token, per agent:** a cap per payment and a daily cap. The daily cap is a budget that
  refills gradually over 24 hours, so a stolen agent key can take at most the daily cap at once.
  A token with no daily cap set is not allowed.
- **Direct payments (`pay`):** only to wallets on the owner's list.
- **Contract calls (`execute`):** only to contract and function pairs on the owner's list, never to
  the token itself or the vault. The vault approves exactly the amount named, makes the call,
  resets the approval to zero and counts the larger of what the target pulled and what the vault
  lost. Whatever was not pulled goes back into the agent's budget. Each call carries a `ref`, for example
  `keccak256(orderId, recipientsRoot)` for a private payout, so the owner can audit it later.
- **Refund check (factory VERSION 4):** for an approved call, the owner can name the argument that
  says who gets the money back if the call fails later, such as the depositor of a bridge deposit
  (`setRefundArgument`). The vault then refuses the call unless that argument is the vault or the
  owner's wallet, so an agent that writes its own call can't name itself for a refund.
- **Pause:** the owner's wallet or an optional guardian stops all agent spending. Resuming needs
  both owner keys. The guardian can do nothing else, apart from cancelling queued changes and
  recoveries.
- **Withdrawals:** both owner keys, and only to the wallet fixed when the vault was made (changing
  that wallet waits 48 hours). They work while paused.
- **No ETH, no upgrade proxy, no admin key,** reentrancy guards on every function that moves money.

## Owner keys and the 48-hour wait

Every owner action goes through `ownerAction(action, pqPublicKey, pqSignature)`. It must come from
the owner's wallet and carry an ML-DSA-44 signature over
`keccak256(op, chainid, vault, nonce, keccak256(action))`, checked by the verifier the factory
was made with: [MlDsaEvmVerifier](contracts/MlDsaEvmVerifier.sol) (plain Solidity, see
[contracts/pq](contracts/pq/)) or the Stylus one in [pq-verifier](../pq-verifier/). The nonce moves on every use, so a signature works once, on one
vault, on one chain, for one action.

- **At once:** withdraw, unpause, revoke an agent, lower a cap, remove a wallet or contract,
  shorten an agent's expiry, turn on a refund check.
- **Also after 48 hours:** remove or move a refund check.
- **After 48 hours:** raise a cap, add a wallet or contract, add or extend an agent, change the
  private-payout recipient root, the guardian, the withdrawal wallet or either owner key. Anyone can
  run a queued change with `executeQueued` once the wait is over, within 14 days. The owner or
  guardian can cancel it during the wait; the guardian can't cancel its own replacement.
- **Wallet alone, at once:** `pause` and `revokeAgentNow`, so an owner can stop spending fast.

## Key recovery

Either owner key can replace the other after 14 days:

- **Lost post-quantum key:** `startPqKeyRecovery` from the wallet. The post-quantum key
  (`cancelRecoveryWithPq`) or the guardian (`cancelRecovery`) can stop it.
- **Lost wallet:** `startWalletRecovery` with a post-quantum signature, which anyone can send. The
  wallet or the guardian can stop it.

`finishRecovery` runs it after the wait. One recovery at a time. Someone holding only one stolen
key can keep starting recoveries, but can't move money or change a rule with it, so owners should
watch for `RecoveryStarted` events.

## Tests

100 tests. 6 of them are stateful attack tests: the test runner plays 256 random sequences of calls
as the agent, the owner and an attacker, and after every step checks that no attack
went through, spending never beat the refilling cap, no cap went up without the 48-hour wait, the
owner's settings never changed, money only reached approved places and no approval was left
behind.

The other 94 cover agent spending (a router that tries to pull more than approved, one that
tries to call back in, one that pulls nothing, one that pulls and sends the tokens back, a token
allowlisted as a target by mistake), the owner signature (a bad signature, the wrong key, a replay,
a signature for another action, vault or chain, a wallet or key alone), the 48-hour wait and its
cancel and expiry rules, both recoveries and who can cancel them, the launch cap, and the refund
check (an agent naming itself or anyone else, a dirty address word, a short call, a change of
owner, and the 48-hour wait to remove it). 6 of them are fuzz tests (256 runs each).

These tests use a stand-in verifier so they stay fast. The real Solidity verifier is tested in
[agent/test/evm-verifier.test.ts](../agent/test/evm-verifier.test.ts) against all NIST, noble
and Wycheproof test cases and with a real vault; the Stylus one in [pq-verifier](../pq-verifier/).

Breaking any of these makes at least one test fail: the daily cap check, the approval reset, the
recipient check, the pause check, the chain id or vault address in the signed message, the nonce,
the key check, the 48-hour wait, the 14-day expiry, the guardian limit, the recovery wait and
counting what a target pulled.

The same six rules are fuzzed with Trail of Bits' [Medusa](https://github.com/crytic/medusa)
through [test/medusa/VaultMedusa.sol](test/medusa/VaultMedusa.sol), which reuses the invariant
test's handler. CI runs it for five minutes on every push. To run it yourself (needs `medusa` and
`crytic-compile` installed):

```
npm run fuzz:medusa
```

[test/SharedBudget.t.sol](test/SharedBudget.t.sol) has 26 more tests for the shared budget across
chains (factory VERSION 5, [docs/shared-budget.md](../docs/shared-budget.md)). They run two chains
in one test network and play Reactive Network: each hub log goes to the ledger, and each answer
comes back through that chain's callback proxy. They cover two requests at once where only one
fits, the vault's own caps still applying, unspent amounts given back, a failed call, a pause or a
removed wallet before the answer, a request given up before or after the ledger saw it, a
duplicate log, the lowest cap winning, the 48-hour wait to raise or unlink, the daily reset, who
can answer or report, and the contract sizes. A fuzz test sends random requests on both chains at
once and checks the total never passes the cap.

The Slither scan results are in [docs/security-scan.md](../docs/security-scan.md).

```
npm ci
npm test
npx hardhat test solidity --gas-stats
```

The build uses the solc WASM compilers from npm (0.8.28, and 0.8.30 with the IR pipeline for
the vendored verifier, as upstream), so it needs no compiler download.

## Gas (local test network)

| Action | Gas |
| --- | --- |
| Agent pays a wallet | about 61k (95k the first time) |
| Agent calls a router or deposit | about 98k to 133k |
| Owner action, not counting the post-quantum check | about 53k to 94k |
| Owner action with the Solidity post-quantum check | about 1.33M |
| Register an owner's post-quantum key (deploy its blob, once per key) | about 4.4M |
| Post-quantum check (Stylus, estimate, once Stylus reopens) | about 120k to 200k more |
| Run a queued change | about 42k to 63k |
| Make a vault | about 2.9M |

Vault runtime code is 13.4 KB and the factory 15.2 KB, under the 24 KB limit. On Arbitrum at
0.01 gwei, 300k gas is about 0.000003 ETH.
