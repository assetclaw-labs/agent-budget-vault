-- AssetClaw agent budget vaults: totals by chain since launch (Dec 17, 2026)
WITH vaults AS (
  -- Every vault made by the AssetClaw factory: VaultCreated(owner, vault, withdrawTo, guardian)
  SELECT 'Arbitrum One' AS chain, varbinary_substring(topic2, 13, 20) AS vault, block_time AS created
  FROM arbitrum.logs
  WHERE contract_address = 0x42E8371CEc47560550724Ba9b1f9DA90FE2052e8
    AND topic0 = 0x65f3b3eb308975062edaa844d30896caad06d8482fdb020b3e1557f17f5a76c7
    AND block_date >= DATE '2026-12-17'
  UNION ALL
  SELECT 'Robinhood Chain', varbinary_substring(topic2, 13, 20), block_time
  FROM robinhood.logs
  WHERE contract_address = 0x42E8371CEc47560550724Ba9b1f9DA90FE2052e8
    AND topic0 = 0x65f3b3eb308975062edaa844d30896caad06d8482fdb020b3e1557f17f5a76c7
    AND block_date >= DATE '2026-12-17'
),
stablecoins (chain, token, symbol) AS (
  -- The launch cap's stablecoins: 6 decimals each, counted at $1
  VALUES
    ('Arbitrum One', 0xaf88d065e77c8cC2239327C5EDb3A432268e5831, 'USDC'),
    ('Arbitrum One', 0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9, 'USDT0'),
    ('Arbitrum One', 0x004B506865409877C9fA29bfb1eBA929984B9bbC, 'USDG'),
    ('Robinhood Chain', 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168, 'USDG')
),
events AS (
  -- AgentPaid(agent, token, to, amount): an agent paid an approved wallet
  SELECT 'Arbitrum One' AS chain, block_time, tx_hash, contract_address AS vault, 'Payment' AS kind,
         varbinary_substring(topic2, 13, 20) AS token, varbinary_to_uint256(data) AS amount
  FROM arbitrum.logs
  WHERE topic0 = 0xac813b7e314a0216937305e893dd816a0145eac4d1356703094272e64848cd38
    AND block_date >= DATE '2026-12-17'
  UNION ALL
  SELECT 'Robinhood Chain', block_time, tx_hash, contract_address, 'Payment',
         varbinary_substring(topic2, 13, 20), varbinary_to_uint256(data)
  FROM robinhood.logs
  WHERE topic0 = 0xac813b7e314a0216937305e893dd816a0145eac4d1356703094272e64848cd38
    AND block_date >= DATE '2026-12-17'
  UNION ALL
  -- AgentCalled(agent, target, selector, token, spent, ref): an agent called an allowed contract.
  -- A call to Relay's depository is an AssetClaw bridge (SilentSwap, both routes).
  SELECT 'Arbitrum One', block_time, tx_hash, contract_address,
         CASE WHEN varbinary_substring(topic2, 13, 20) = 0x4cd00e387622c35bddb9b4c962c136462338bc31 THEN 'Bridge' ELSE 'Other contract' END,
         varbinary_substring(data, 45, 20), varbinary_to_uint256(varbinary_substring(data, 65, 32))
  FROM arbitrum.logs
  WHERE topic0 = 0xa2544e7a2138853b44c6c06ee2723aa3364dd74315b25689d0179824dd7ffab2
    AND block_date >= DATE '2026-12-17'
  UNION ALL
  SELECT 'Robinhood Chain', block_time, tx_hash, contract_address,
         CASE WHEN varbinary_substring(topic2, 13, 20) = 0x4cd00e387622c35bddb9b4c962c136462338bc31 THEN 'Bridge' ELSE 'Other contract' END,
         varbinary_substring(data, 45, 20), varbinary_to_uint256(varbinary_substring(data, 65, 32))
  FROM robinhood.logs
  WHERE topic0 = 0xa2544e7a2138853b44c6c06ee2723aa3364dd74315b25689d0179824dd7ffab2
    AND block_date >= DATE '2026-12-17'
),
spend AS (
  -- Only events from AssetClaw vaults, in the launch stablecoins
  SELECT e.chain, e.block_time, e.tx_hash, e.vault, e.kind, s.symbol,
         CAST(e.amount AS double) / 1e6 AS usd
  FROM events e
  JOIN vaults v ON v.chain = e.chain AND v.vault = e.vault
  JOIN stablecoins s ON s.chain = e.chain AND s.token = e.token
)
SELECT v.chain,
       count(DISTINCT v.vault) AS vaults,
       coalesce(sum(CASE WHEN s.kind = 'Payment' THEN s.usd END), 0) AS payments_usd,
       coalesce(sum(CASE WHEN s.kind = 'Bridge' THEN s.usd END), 0) AS bridges_usd,
       coalesce(sum(s.usd), 0) AS total_usd,
       count(s.tx_hash) AS transactions
FROM vaults v
LEFT JOIN spend s ON s.chain = v.chain AND s.vault = v.vault
GROUP BY 1
ORDER BY 1
