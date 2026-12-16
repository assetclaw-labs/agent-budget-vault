// Volume tracking: reads what agents spent through every vault a factory made, from the vault's
// own events, and totals it per token and UTC day.
//
// Two events count, both emitted only after the money has left the vault:
//   AgentPaid    an agent paid an approved wallet directly ("direct")
//   AgentCalled  an agent sent tokens through an approved contract, such as a bridge router or a
//                private-payout deposit ("through contract"); `spent` is what the contract pulled
// Each payment is counted once, on the chain where it left the vault. A bridge or private payout
// that lands on another chain is not counted again there, because the vault never sees it arrive.
// Rows carry the transaction hash and log index, so a dashboard that also reads AssetClaw's bridge
// data can drop duplicates.
//
// Refusals are not on-chain: the tools check the limits first and send nothing, and a payment the
// vault refuses reverts, which leaves no event. The agent run reports its refusals in its summary.

import { type Address, type Hex, type PublicClient, erc20Abi, formatUnits, getAddress, parseAbiItem } from "viem";

const vaultCreated = parseAbiItem(
  "event VaultCreated(address indexed owner, address indexed vault, address withdrawTo, address guardian)",
);
const agentPaid = parseAbiItem(
  "event AgentPaid(address indexed agent, address indexed token, address indexed to, uint256 amount)",
);
const agentCalled = parseAbiItem(
  "event AgentCalled(address indexed agent, address indexed target, bytes4 selector, address token, uint256 spent, bytes32 ref)",
);

export type Kind = "direct" | "through contract";

export interface VolumeRow {
  chainId: number;
  day: string; // UTC, YYYY-MM-DD
  time: number;
  vault: Address;
  agent: Address;
  token: Address;
  amount: bigint;
  kind: Kind;
  /** The approved wallet (direct) or the contract that pulled the tokens (through contract). */
  to: Address;
  /** The caller's reference for a contract call, such as keccak256(orderId, recipientsRoot). */
  ref?: Hex;
  txHash: Hex;
  logIndex: number;
}

export interface TokenInfo {
  symbol: string;
  decimals: number;
}

export interface DayTotal {
  day: string;
  token: Address;
  symbol: string;
  payments: number;
  amount: string; // in whole units, such as "80"
  direct: string;
  throughContract: string;
  agents: number;
  vaults: number;
}

export interface VolumeReport {
  chainId: number;
  factory: Address;
  fromBlock: bigint;
  toBlock: bigint;
  vaults: Address[];
  rows: VolumeRow[];
  tokens: Record<Address, TokenInfo>;
  days: DayTotal[];
}

export interface ReadVolumeOptions {
  fromBlock: bigint;
  toBlock?: bigint;
  /** Blocks per getLogs call. Halved automatically when the RPC refuses a range. */
  chunk?: bigint;
  log?: (msg: string) => void;
}

/** Reads every vault the factory made and every agent payment from them, from `fromBlock` on. */
export async function readVolume(
  client: PublicClient,
  factory: Address,
  opts: ReadVolumeOptions,
): Promise<VolumeReport> {
  const chainId = await client.getChainId();
  const toBlock = opts.toBlock ?? (await client.getBlockNumber());
  let chunk = opts.chunk ?? 50_000n;
  const vaults: Address[] = [];
  const rows: VolumeRow[] = [];
  const times = new Map<bigint, number>();

  async function timeOf(block: bigint) {
    let t = times.get(block);
    if (t === undefined) {
      t = Number((await client.getBlock({ blockNumber: block })).timestamp);
      times.set(block, t);
    }
    return t;
  }

  let from = opts.fromBlock;
  while (from <= toBlock) {
    const to = from + chunk - 1n > toBlock ? toBlock : from + chunk - 1n;
    let created, paid, called;
    try {
      created = await client.getLogs({ address: factory, event: vaultCreated, fromBlock: from, toBlock: to });
      for (const l of created) vaults.push(getAddress(l.args.vault as Address));
      [paid, called] =
        vaults.length === 0
          ? [[], []]
          : await Promise.all([
              client.getLogs({ address: vaults, event: agentPaid, fromBlock: from, toBlock: to }),
              client.getLogs({ address: vaults, event: agentCalled, fromBlock: from, toBlock: to }),
            ]);
    } catch (e) {
      if (chunk <= 100n) throw e;
      // Undo this chunk's vaults; they are found again with the smaller range.
      if (created) vaults.splice(vaults.length - created.length, created.length);
      chunk /= 2n;
      opts.log?.(`The RPC refused a range; trying ${chunk} blocks at a time.`);
      continue;
    }
    for (const l of paid) {
      const time = await timeOf(l.blockNumber);
      rows.push({
        chainId,
        day: dayOf(time),
        time,
        vault: getAddress(l.address),
        agent: getAddress(l.args.agent as Address),
        token: getAddress(l.args.token as Address),
        amount: l.args.amount as bigint,
        kind: "direct",
        to: getAddress(l.args.to as Address),
        txHash: l.transactionHash,
        logIndex: l.logIndex,
      });
    }
    for (const l of called) {
      const spent = l.args.spent as bigint;
      if (spent === 0n) continue; // the contract pulled nothing, so nothing left the vault
      const time = await timeOf(l.blockNumber);
      rows.push({
        chainId,
        day: dayOf(time),
        time,
        vault: getAddress(l.address),
        agent: getAddress(l.args.agent as Address),
        token: getAddress(l.args.token as Address),
        amount: spent,
        kind: "through contract",
        to: getAddress(l.args.target as Address),
        ref: l.args.ref as Hex,
        txHash: l.transactionHash,
        logIndex: l.logIndex,
      });
    }
    from = to + 1n;
  }

  rows.sort((a, b) => a.time - b.time || a.logIndex - b.logIndex);
  const tokens: Record<Address, TokenInfo> = {};
  for (const token of new Set(rows.map((r) => r.token))) tokens[token] = await tokenInfo(client, token);
  return { chainId, factory, fromBlock: opts.fromBlock, toBlock, vaults, rows, tokens, days: totals(rows, tokens) };
}

/** Totals per UTC day and token, oldest first. */
export function totals(rows: VolumeRow[], tokens: Record<Address, TokenInfo>): DayTotal[] {
  const groups = new Map<string, VolumeRow[]>();
  for (const r of rows) {
    const k = `${r.day}|${r.token}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  return [...groups.values()]
    .map((g) => {
      const { day, token } = g[0];
      const t = tokens[token] ?? { symbol: "?", decimals: 18 };
      const sum = (k?: Kind) => g.filter((r) => !k || r.kind === k).reduce((s, r) => s + r.amount, 0n);
      return {
        day,
        token,
        symbol: t.symbol,
        payments: g.length,
        amount: formatUnits(sum(), t.decimals),
        direct: formatUnits(sum("direct"), t.decimals),
        throughContract: formatUnits(sum("through contract"), t.decimals),
        agents: new Set(g.map((r) => r.agent)).size,
        vaults: new Set(g.map((r) => r.vault)).size,
      };
    })
    .sort((a, b) => a.day.localeCompare(b.day) || a.symbol.localeCompare(b.symbol));
}

/** The block where the factory made its first vault (the deploy's demo vault), found by scanning
 *  back from a later block, such as the deploy's owner-action transaction. */
export async function findStartBlock(
  client: PublicClient,
  factory: Address,
  firstVault: Address,
  laterBlock: bigint,
  chunk = 10_000n,
): Promise<bigint> {
  let to = laterBlock;
  while (to >= 0n) {
    const from = to >= chunk ? to - chunk + 1n : 0n;
    let logs;
    try {
      logs = await client.getLogs({
        address: factory,
        event: vaultCreated,
        args: { vault: firstVault },
        fromBlock: from,
        toBlock: to,
      });
    } catch (e) {
      if (chunk <= 100n) throw e;
      chunk /= 2n; // the RPC refused the range
      continue;
    }
    if (logs.length > 0) return logs[0].blockNumber;
    if (from === 0n) break;
    to = from - 1n;
  }
  throw new Error(`The factory's first vault ${firstVault} was never created before block ${laterBlock}.`);
}

async function tokenInfo(client: PublicClient, token: Address): Promise<TokenInfo> {
  try {
    const [symbol, decimals] = await Promise.all([
      client.readContract({ address: token, abi: erc20Abi, functionName: "symbol" }),
      client.readContract({ address: token, abi: erc20Abi, functionName: "decimals" }),
    ]);
    return { symbol, decimals };
  } catch {
    return { symbol: token.slice(0, 10), decimals: 18 };
  }
}

function dayOf(unix: number) {
  return new Date(unix * 1000).toISOString().slice(0, 10);
}
