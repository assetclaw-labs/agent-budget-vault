# Code scan (Slither)

Slither 0.11 on the vault contracts, December 16, 2026, with OpenZeppelin excluded. Run on the
output of the project's own compiler (solc 0.8.28 from npm).

| Finding | Severity | What we did |
| --- | --- | --- |
| Balance read before the call in `_callWithExactApproval` | High | Fixed. A target could send tokens back during the call so the vault counted less than it pulled and gave budget back. The vault now counts the larger of what the target pulled through the approval and what the vault lost overall. A test with a router that pulls and sends back covers it. |
| Budget refund written after the external call | Medium | By design. `execute` and every other function that moves money or changes settings share one reentrancy lock, and a test with a router that calls back in covers it. `available()` can read a stale value during the call; nothing on-chain relies on it. |
| Strict equality on enums, selectors and zero checks | Medium | False positive: these compare state the contract sets itself, not balances. |
| No zero check on the guardian | Low | By design: no guardian is a valid choice. |
| Timestamp comparisons | Low | By design: expiry, the refilling cap, the 48-hour wait and the 14-day recovery all need time. Sequencer time drift of seconds doesn't matter at these scales. |
| Low-level calls, inline assembly | Informational | Needed to call approved targets, pass revert reasons through and run settings through the vault itself. |
| Unindexed address in events | Informational | Fixed: `by` is now indexed on `ActionCancelled` and `RecoveryCancelled`. |
| Different pragmas, long literal | Informational | From OpenZeppelin and the factory's address prediction; no change needed. |

To run it again:

```
pip install slither-analyzer
# compile with any solc 0.8.28, then
slither vault --solc-remaps "@openzeppelin/=vault/node_modules/@openzeppelin/" --exclude-dependencies
```

A scan isn't an audit. The plan still keeps a deposit cap on mainnet until an outside review.
