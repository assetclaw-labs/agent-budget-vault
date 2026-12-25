# Code scan (Slither)

Slither 0.11 on the vault contracts, December 16, 2026, with OpenZeppelin excluded. Run on the
output of the project's own compilers (solc 0.8.28 from npm, and solc 0.8.30 with via-IR for the
vendored post-quantum verifier).

| Finding | Severity | What we did |
| --- | --- | --- |
| Balance read before the call in `_callWithExactApproval` | High | Fixed. A target could send tokens back during the call so the vault counted less than it pulled and gave budget back. The vault now counts the larger of what the target pulled through the approval and what the vault lost overall. A test with a router that pulls and sends back covers it. Slither still names the pattern (a balance read before the call), because the before-and-after comparison is how the fix works. |
| Budget refund written after the external call | Medium | By design. `execute` and every other function that moves money or changes settings share one reentrancy lock, and a test with a router that calls back in covers it. `available()` can read a stale value during the call; nothing on-chain relies on it. |
| Strict equality on enums, selectors and zero checks | Medium | False positive: these compare state the contract sets itself, not balances. |
| No zero check on the guardian | Low | By design: no guardian is a valid choice. |
| Timestamp comparisons | Low | By design: expiry, the refilling cap, the 48-hour wait and the 14-day recovery all need time. Sequencer time drift of seconds doesn't matter at these scales. |
| Low-level calls, inline assembly | Informational | Needed to call approved targets, pass revert reasons through and run settings through the vault itself. |
| Unindexed address in events | Informational | Fixed: `by` is now indexed on `ActionCancelled` and `RecoveryCancelled`. |
| Different pragmas, long literal | Informational | From OpenZeppelin and the factory's address prediction; no change needed. |
| Calls in a loop in `launchHeld` | Low | By design: the launch cap reads the vault's balance of each of its stablecoins, at most 8, all fixed at deploy. Added December 17, 2026, with the launch cap; the scan then listed 51 findings (1 High, 6 Medium, 17 Low, 27 Informational) and no new High or Medium. |

## Post-quantum verifier

Scanned again after the switch to the Solidity ML-DSA-44 verifier (commit 9a95e2e).

| Contract | Findings | What we did |
| --- | --- | --- |
| `MlDsaEvmVerifier` (our adapter) | None | Nothing to do. |
| `contracts/pq/` (vendored from Fireblocks Labs) | Informational only: inline assembly, 15 unused library helpers, one constant's name | No change. The assembly is how the verifier keeps gas down; the compiler leaves unused helpers out of the bytecode; we keep the vendored files as close to upstream as we can so they stay easy to compare. |

The vault's own findings are the same as in the table above.

## Shared budget (contracts/shared/)

Added to the scan on December 25, 2026 (factory VERSION 7, not deployed). The first run found two
High and two Medium findings, none of them a real bug.

| Finding | Severity | What we did |
| --- | --- | --- |
| `ReactivePayer._pay` sends ETH to an arbitrary address | High | False positive. `_pay` only ever pays `serviceProvider`, an immutable set at deploy (Reactive's system contract for the ledger, a chain's callback proxy for a hub). `pay()` can only be called by that same address, and `coverDebt()` pays it too. Rewritten so the destination is the immutable itself; Slither still flags a call with value, so it's on the reviewed list. |
| `SharedBudgetLedger._members` never initialised | High | False positive: members were added through a storage pointer. Now pushed through the mapping directly, and the finding is gone. |
| Strict equality on the day in `spentToday` | Medium | Not a risk (it compares a day the ledger set itself), but rewritten with `<`, and the finding is gone. |
| `delivered` never initialised in `SharedBudgetHub.decide` | Medium | It started as false on purpose. Now set explicitly, and the finding is gone. |

## Checks on every commit

Since December 16, 2026, [CI](../.github/workflows/ci.yml) runs Slither on every push and pull
request and fails on any High or Medium finding that isn't one of those reviewed above, listed in
[slither-reviewed.json](slither-reviewed.json). Low and Informational findings are listed in the run
summary but don't fail it. The same run also does:

- **Medusa fuzzing.** Trail of Bits' Medusa (v1.5.1) fuzzes the vault's six safety rules for five
  minutes, through [VaultMedusa.sol](../vault/test/medusa/VaultMedusa.sol). Locally, about 350,000
  calls found no broken rule. To check that it can catch real bugs, we planted two: skipping the
  recipient check broke two rules within seconds, and letting an agent spend twice its daily
  budget broke one, after we added a check of what was left today to the test handler.
  A second target, [SharedMedusa.sol](../vault/test/medusa/SharedMedusa.sol), fuzzes the shared-budget
  vault's three rules (added December 25, 2026). The same handler in Hardhat's invariant test catches both
  refund bugs found in the Dec 25 audit when they are put back.
- **Wycheproof.** Both ML-DSA-44 verifiers, the Solidity one and the Stylus one, give the expected
  answer on all 180 of Google's Wycheproof verification cases (77 valid, 103 invalid). Wycheproof's
  "zero public key" cases verify by design, because anyone can sign for such a key; a test checks
  that the owner tools refuse to register every one of them. The vault stores only the key's hash,
  so this check is off-chain (see Known limits in [SECURITY.md](../SECURITY.md)).

To run Slither yourself:

```
pip install slither-analyzer==0.11.6
cd vault && npm ci && npm run tool-build
cd ../.tool-build && slither . --hardhat-ignore-compile --exclude-dependencies --json out.json
cd ../vault && node scripts/slither-check.mjs ../.tool-build/out.json
```

After reviewing a new finding and explaining it in the table above, add it to the list with
`node scripts/slither-check.mjs ../.tool-build/out.json --write-reviewed`.

A scan isn't an audit. The plan still keeps a deposit cap on mainnet until an outside review.
