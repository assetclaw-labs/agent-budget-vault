# Vault contracts (Solidity)

`AgentBudgetVault` holds an owner's stablecoins and lets AI agents spend them only inside the
limits the owner set. `AgentBudgetVaultFactory` makes one vault per owner at a predictable address.

Status: week 2 build. Tested locally only. Nothing is deployed. Unaudited.

## What the vault enforces

- **Agents:** each agent key has an expiry and can be revoked at once.
- **Per token, per agent:** a cap per payment and a daily cap. The daily cap is a budget that
  refills gradually over 24 hours, so a stolen agent key can take at most the daily cap at once.
  A token with no daily cap set is not allowed.
- **Direct payments (`pay`):** only to wallets on the owner's list.
- **Contract calls (`execute`):** only to contract and function pairs on the owner's list, never to
  the token itself or the vault. The vault approves exactly the amount named, makes the call,
  resets the approval to zero and checks how much actually left. Whatever was not pulled goes back
  into the agent's budget. Each call carries a `ref`, for example
  `keccak256(orderId, recipientsRoot)` for a private payout, so the owner can audit it later.
- **Pause:** the owner or an optional guardian stops all agent spending. Only the owner resumes.
  The guardian can do nothing else.
- **Withdrawals:** owner only, and only to the wallet fixed when the vault was made. They work
  while paused.
- **No ETH, no upgrade proxy, no admin key,** reentrancy guards on every function that moves money.

## Not built yet (week 3)

Today the owner acts with a normal wallet signature and every setting changes at once. Week 3 puts
each change that loosens limits behind a 48-hour timelock and a post-quantum (ML-DSA-44) owner
signature checked by [pq-verifier](../pq-verifier/), adds a way to change the owner key, and moves
the recipient-list root behind the same rules.

## Tests

39 tests: 36 unit tests, including a router that tries to pull more than approved, a router that
tries to call back in, a router that pulls nothing and a token allowlisted as a target by mistake,
plus 3 fuzz tests (256 runs each) that check no sequence of payments beats the refilling cap and
no call spends more than the agent named. Breaking the daily cap check, the approval reset, the
recipient check or the pause check each makes at least one test fail.

```
npm ci
npm test
npx hardhat test solidity --gas-stats
```

The build uses the solc 0.8.28 WASM compiler from the `solc` npm package, so it needs no compiler
download.

## Gas (local test network)

| Action | Gas |
| --- | --- |
| Agent pays a wallet | about 61k (95k the first time) |
| Agent calls a router or deposit | about 98k to 133k |
| Owner withdraws | about 62k |
| Make a vault | about 1.5M |

On Arbitrum at 0.01 gwei, 133k gas is about 0.0000013 ETH.
