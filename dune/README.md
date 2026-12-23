# Dune queries for agent budget vaults

Three queries that read every AssetClaw vault on Arbitrum One and Robinhood Chain
straight from the chain: no backend, no key. They count agent spending in the
launch cap's stablecoins (USDC, USDT0 and USDG on Arbitrum One, USDG on Robinhood
Chain), each at $1.

| File | What it shows | Chart |
|---|---|---|
| [1-daily-volume.sql](1-daily-volume.sql) | Spending per day, by chain and kind (Payment, Bridge, Other contract) | Bar chart: x `day`, y `usd`, group by `chain` |
| [2-totals.sql](2-totals.sql) | Vaults, payments, bridges and total per chain | Table, or a Counter on `total_usd` |
| [3-recent.sql](3-recent.sql) | The latest 100 payments and bridges | Table |

How they work:
- Vaults are found from the factory's `VaultCreated` events (factory
  `0x42E8…52e8`, the same address on both chains), so a look-alike contract
  emitting the same events isn't counted.
- `AgentPaid` is a payment to an approved wallet. `AgentCalled` is a call to an
  allowed contract; a call to Relay's depository (`0x4cd0…bc31`, where both
  SilentSwap routes deposit) is an AssetClaw bridge.
- Byte offsets: an address in a topic is bytes 13 to 32. In `AgentCalled` data,
  the token is bytes 45 to 64 and the amount spent bytes 65 to 96 (Dune counts
  from 1). Checked against events encoded from the contract's own ABI.

If Robinhood Chain shows no row in `2-totals.sql`, Dune's `robinhood` tables
don't have the vault's chain yet; the repo's daily Volume report reads both chains
either way.
