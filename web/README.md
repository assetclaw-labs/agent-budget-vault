# Agent budget page

A web page for vault owners, on the test networks (Arbitrum Sepolia and Robinhood Chain testnet)
and on the real ones (Arbitrum One and Robinhood Chain), where vaults have a $500 launch cap.
Nothing here has had an outside review yet, so keep only small amounts on the real networks.

What it does:

- **Post-quantum key.** Makes the owner's ML-DSA-44 key in the browser from a random 32-byte
  seed and refuses degenerate keys. Only an encrypted backup is saved: AES-256-GCM, under a
  key stretched from the owner's password with scrypt. The backup goes in the browser and in a
  file the owner downloads or copies. The seed is never sent anywhere.
- **Key on chain.** Deploys the key's "blob" contract from the owner's wallet. That is one
  transaction of about 13 million gas. The blob's address goes into the backup, because every
  signature needs it.
- **Vault.** Creates the vault only after the backup is saved. A payout address and a guardian
  are optional. On a factory with `VERSION` 2, "Give an agent its first budget now" sets the
  agent, its limits and its wallets in the same transaction, so the agent can spend at once. The vault's address also goes into the backup, for recovery after a lost wallet.
- **Launch cap.** On a factory with `VERSION` 3 and a launch cap, the page says so before you
  create a vault, shows how much of the cap the vault holds, warns when it's over (agents can't
  spend until you withdraw the extra), refuses an "Add money" that would go over or use a token the
  cap doesn't count, and only offers budgets in the cap's stablecoins.
- **AssetClaw bridge.** On Arbitrum One and Robinhood Chain the page knows one contract by name:
  Relay's depository, where both SilentSwap routes deposit (`depositErc20`, the same address on
  both chains, in [src/lib/calls.ts](src/lib/calls.ts)). Ticking it on the create form allows it
  from creation. On an existing vault, "Allow AssetClaw bridge (SilentSwap)" queues the change for
  48 hours, and Remove stops it at once. With it allowed, AssetClaw's `bridge_build` with `vault`
  builds one `execute` call that agents send from their own wallet.
- **Agents.** Gives an agent a budget: how many days, the token, the most per payment and per
  day, and the wallets it may pay. Each change is a wallet transaction carrying a post-quantum
  signature. New agents, higher limits and new wallets wait 48 hours, and then anyone can run
  them from "Changes waiting".
- **Test tokens.** "Get 100 test tUSD" mints the agent run's test token, which has no value,
  to the connected wallet. It's offered only on the test networks, first checks that a contract
  is there with the tUSD symbol and 6 decimals, and fills the token into "Add money".
- **Watching.** Shows balances, what each agent has left today, and the latest payments.
- **Stopping.** "Pause all agent spending" is one tap from the owner's or the guardian's wallet.
  "Revoke now" stops one agent. Unpausing and withdrawing need the post-quantum key and take
  effect at once.
- **Recovery.** For a lost key, the owner's wallet starts replacing it with a new key. For a
  lost wallet, a new wallet opens the key from its backup file and starts moving the vault to
  itself. Both take 14 days, and the old wallet, the old key or the guardian can cancel. The
  page warns whenever a recovery is waiting.

The page checks every digest against the vault's own before signing, and checks the blob's code
on chain before using it. Factory addresses come from [deployments/](../deployments/), so a link
can't point the page at another factory. The page reuses the tested owner tools in
[agent/src](../agent/src/) for the ABI, owner actions and the blob.

It's published at https://assetclaw-labs.github.io/agent-budget-vault/ by
[pages.yml](../.github/workflows/pages.yml) whenever the page changes on main.

On a phone, open the page in a wallet app's built-in browser, such as the Browser tab in
MetaMask, so the page can reach the wallet.

## Run it

```
cd ../vault && npm ci && npx hardhat build
cd ../agent && npm ci
cd ../web && npm ci
npm run dev        # http://localhost:5173
npm run build      # static files in dist/
npm test           # backup, key and the whole owner flow on an in-process chain
npm run e2e        # the page in Chromium against `hardhat node` (needs `npx playwright install chromium`)
```

For a local chain, deploy the stack to `hardhat node` and open the page from localhost with
`?local=<factory address>&token=<test token address>`. `e2e/run.ts` does exactly that.

## Tests

- `test/backup.test.ts`: the backup gives the same key back with the right password, and
  refuses a wrong password, a changed file and absurd settings. Also covers the vault key per
  chain, and how waiting changes are described.
- `test/flow.test.ts`: the functions the page calls, on Hardhat's in-process chain with the real
  verifier. Covers key, blob, vault, a budget queued and run after 48 hours, a payment, pause by
  the guardian, unpause, a wallet recovery that is cancelled with the key, then started
  again and finished, a second vault created with its first budget that pays at once, and a vault
  from a capped factory whose agent stops once the vault holds more than the cap.
- `test/launch.test.ts`: what "Add money" says on a capped vault.
- `e2e/run.ts`: the built page in Chromium, with a stand-in wallet that forwards to
  `hardhat node`. It goes through the same story by tapping the page, including the test tUSD
  button and opening the backup file on a second "phone" and finishing the wallet recovery
  there. Last, a third owner creates a vault with its first budget, and the agent pays at once.

CI runs all three on every push ([ci.yml](../.github/workflows/ci.yml), job `web`).
