# Agent tools (TypeScript)

Tools and an MCP server that let an AI agent spend from an
[AgentBudgetVault](../vault/) inside the limits its owner set, plus helpers for the owner's
post-quantum key.

Status: week 4 build. Tested on a local chain only. Nothing is deployed. Unaudited.

Needs Node 22.18 or later, which runs the TypeScript files directly.

## MCP server

The server holds only the agent's own key. It can't change limits, withdraw or add wallets,
and the vault enforces every limit on-chain whatever the server does.

```
VAULT_ADDRESS=0x... RPC_URL=https://... AGENT_PRIVATE_KEY=0x... node src/mcp.ts
```

| Tool | What it does |
| --- | --- |
| `vault_budget` | Caps, what's left now, expiry and whether the vault is paused |
| `vault_pay` | Pays a wallet on the owner's list, amount in whole units such as `12.5` |
| `vault_call` | Calls an approved contract and function, such as a bridge router |
| `vault_call_from_build` | Takes a bridge or swap build meant for a wallet (approve, then call) and sends it as one vault call |
| `vault_private_payout_ref` | Makes the `ref` for a private payout: `keccak256(orderId, recipientsRoot)` |

Every tool checks the limits first and answers with a plain reason, such as "That is over the
cap of 100 per payment", instead of sending a transaction that would fail. On a vault with a
launch cap, they also refuse to spend while the vault holds more than the cap.

## Library

```ts
import { readBudget, pay, callContract, fromBuild, privatePayoutRef } from "./src/vault.ts";
import { newPqKey, encodeAction, ownerAction, mlDsaSigner, executeQueued } from "./src/owner.ts";
```

- `fromBuild(steps)` turns `[approve(token, router, amount), router call]` into one
  `execute` call. It refuses builds that send ETH or approve a different contract from the one
  they call, because the vault only approves the contract it calls.
- `ownerAction` reads the nonce, computes the digest, checks it against the vault's own
  `actionDigest`, signs with the owner's ML-DSA-44 key and sends it from the owner's wallet. A
  change that loosens limits comes back as `queued`; run it with `executeQueued` after 48 hours.
- `newPqKey(seed?)` makes an ML-DSA-44 key with
  [@noble/post-quantum](https://github.com/paulmillr/noble-post-quantum). Keep the seed secret
  and backed up.

## Tests

```
npm ci
(cd ../vault && npm ci && npx hardhat build)
npm test
npm run typecheck
```

14 end-to-end tests run against the real vault and factory on Hardhat's in-process chain: the
48-hour wait during set-up, budgets, payments, refusals, a bridge build sent as one call, the
owner digest matching the vault's, a real ML-DSA-44 signature that fails for another nonce,
chain or vault, the MCP server's tools including a pause, and the deploy check that the workflow
runs. Those use a stand-in verifier.

6 more tests run the real Solidity verifier: all 15 NIST ACVP, 129 noble and 180 Wycheproof
test cases through the
adapter the vault uses, the code-hash pin, degenerate keys, and a real vault with a real ML-DSA-44
owner action (about 1.33M gas). The Stylus verifier is tested in [pq-verifier](../pq-verifier/).

7 more test the agent run and the volume report (`src/agentrun.ts` and `src/volume.ts`, run by
`scripts/agent-run.ts` and `scripts/volume.ts` from the "Agent run" and "Volume report"
workflows): with an older factory set-up queues five owner changes, nothing runs before the 48 hours are up, then the agent
makes two payments and the vault refuses four others with `OverDailyCap`, `RecipientNotAllowed`,
`OverPaymentCap` and `NotAnAgent`, a day later the budget has refilled, and the volume report
counts each payment once, per token and day. One more checks that with this factory a fresh run
creates the vault with its budget and spends at once. Three more cover a factory with a launch cap:
the run puts in at most the cap, the tools refuse to spend once someone sends the vault more, and a
run whose test token the cap doesn't count stops before sending anything. Another checks how the
deploy reads `LAUNCH_CAP` and `LAUNCH_TOKENS`.

`src/pqblob.ts` registers an owner's key for the Solidity verifier: it makes the key from a
32-byte seed, refuses degenerate keys, builds the key "blob" (a port of Fireblocks' `prepare.py`),
deploys it once, and returns the 64-byte `vaultKey` to pass as `publicKey` in `ownerAction()`.

`scripts/preflight.ts` and `scripts/deploy-sepolia.ts` are run by the deploy workflow (see the
root README); both stop unless the RPC is Arbitrum Sepolia.

`npm run abi` copies the ABIs from the vault build into `src/abi.ts`.
