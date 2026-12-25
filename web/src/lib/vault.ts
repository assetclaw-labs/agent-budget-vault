// Reads a vault's state for the page: its settings from the contract, and its agents, approved
// wallets, waiting changes and payments from its own events.

import {
  type Address,
  type Hex,
  type PublicClient,
  decodeFunctionData,
  erc20Abi,
  formatUnits,
  getAddress,
  parseAbiItem,
  parseEventLogs,
  zeroAddress,
} from "viem";
import { factoryAbi, vaultAbi } from "../../../agent/src/abi.ts";
import type { KnownCall, Network } from "./networks.ts";

export interface TokenInfo {
  address: Address;
  symbol: string;
  decimals: number;
  balance: bigint;
}

export interface AgentView {
  address: Address;
  active: boolean;
  expiry: number;
  limits: { token: Address; perPayment: bigint; perDay: bigint; available: bigint }[];
}

export interface QueuedView {
  id: Hex;
  nonce: bigint;
  eta: number;
  action: Hex;
  what: string;
}

export interface PaymentView {
  time: number;
  agent: Address;
  token: Address;
  amount: bigint;
  to: Address;
  kind: "direct" | "through contract";
  txHash: Hex;
}

export interface VaultView {
  address: Address;
  owner: Address;
  pqKeyHash: Hex;
  withdrawTo: Address;
  guardian: Address;
  paused: boolean;
  nonce: bigint;
  recovery: { kind: "none" | "post-quantum key" | "wallet"; eta: number; value: Hex };
  agents: AgentView[];
  recipients: Address[];
  /** refundArgument is the vault's refund check for the call: 0 off, undefined when the
   *  vault is too old to have one (factories before VERSION 4). */
  calls: { target: Address; selector: Hex; refundArgument?: number }[];
  queued: QueuedView[];
  payments: PaymentView[];
  tokens: Record<Address, TokenInfo>;
  /** The launch cap the vault's factory gave it, if any (factory VERSION 3 and later). */
  launch?: LaunchView;
  createdBlock: bigint;
  now: number;
}

/** A launch cap: agents can spend only while the vault holds at most `cap` in `tokens`.
 *  `cap` and `held` are dollars with 18 decimals. */
export interface LaunchView {
  cap: bigint;
  tokens: Address[];
  held: bigint;
}

const vaultCreated = parseAbiItem(
  "event VaultCreated(address indexed owner, address indexed vault, address withdrawTo, address guardian)",
);

/** getLogs over a long range, in pieces small enough for public RPCs. */
export async function getLogsSafe<T>(
  read: (from: bigint, to: bigint) => Promise<T[]>,
  fromBlock: bigint,
  toBlock: bigint,
  chunk = 500_000n,
): Promise<T[]> {
  const out: T[] = [];
  let from = fromBlock;
  while (from <= toBlock) {
    const to = from + chunk - 1n > toBlock ? toBlock : from + chunk - 1n;
    try {
      out.push(...(await read(from, to)));
      from = to + 1n;
    } catch (e) {
      if (chunk <= 1_000n) throw e;
      chunk /= 4n;
    }
  }
  return out;
}

export async function vaultOf(client: PublicClient, net: Network, owner: Address): Promise<Address | undefined> {
  const v = await client.readContract({ address: net.factory, abi: factoryAbi, functionName: "vaultOf", args: [owner] });
  return v === zeroAddress ? undefined : getAddress(v);
}

/** The owner's vault from a factory this network's factory replaced, if any. */
export async function olderVaultOf(client: PublicClient, net: Network, owner: Address): Promise<Address | undefined> {
  for (const f of net.olderFactories ?? []) {
    const v = await vaultOf(client, { ...net, factory: f.factory }, owner);
    if (v) return v;
  }
  return undefined;
}

/** Where this vault was made: by the network's factory or an older one it replaced. */
export async function findVaultOrigin(client: PublicClient, net: Network, vault: Address) {
  const block = await vaultCreatedBlock(client, net, vault);
  if (block !== undefined) return { block, older: false };
  for (const f of net.olderFactories ?? []) {
    const b = await vaultCreatedBlock(client, { ...net, factory: f.factory, fromBlock: f.fromBlock }, vault);
    if (b !== undefined) return { block: b, older: true };
  }
  return undefined;
}

/** The block where the factory made this vault; undefined if this factory never made it. */
export async function vaultCreatedBlock(client: PublicClient, net: Network, vault: Address) {
  // cacheTime 0: right after a create, a cached block number can be older than the vault.
  const latest = await client.getBlockNumber({ cacheTime: 0 });
  const logs = await getLogsSafe(
    (fromBlock, toBlock) =>
      client.getLogs({ address: net.factory, event: vaultCreated, args: { vault }, fromBlock, toBlock }),
    net.fromBlock,
    latest,
  );
  return logs[0]?.blockNumber;
}

export async function tokenInfo(client: PublicClient, token: Address, holder: Address): Promise<TokenInfo> {
  const [symbol, decimals, balance] = await Promise.all([
    client.readContract({ address: token, abi: erc20Abi, functionName: "symbol" }).catch(() => "token"),
    client.readContract({ address: token, abi: erc20Abi, functionName: "decimals" }).catch(() => 18),
    client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [holder] }).catch(() => 0n),
  ]);
  return { address: token, symbol: cleanSymbol(symbol), decimals, balance };
}

/** The factory's VERSION: 2 and up can give a vault its first budget at creation. The first
 *  factories had no VERSION and count as 1. */
export async function factoryVersion(client: PublicClient, factory: Address): Promise<bigint> {
  try {
    return await client.readContract({ address: factory, abi: factoryAbi, functionName: "VERSION" });
  } catch {
    return 1n;
  }
}

/** Token symbols come from the token contract, so anyone can set them: keep only plain characters. */
/** A factory's launch cap and stablecoins. Factories before VERSION 3 have none: cap 0. */
export async function factoryLaunch(
  client: PublicClient,
  factory: Address,
  version: bigint,
): Promise<{ cap: bigint; tokens: Address[] }> {
  if (version < 3n) return { cap: 0n, tokens: [] };
  const [cap, tokens] = await Promise.all([
    client.readContract({ address: factory, abi: factoryAbi, functionName: "launchCap" }),
    client.readContract({ address: factory, abi: factoryAbi, functionName: "launchTokens" }),
  ]);
  return { cap, tokens: tokens.map((t) => getAddress(t)) };
}

/** A vault's launch cap, or undefined when it has none (or was made before launch caps). */
export async function vaultLaunch(client: PublicClient, vault: Address): Promise<LaunchView | undefined> {
  let cap: bigint;
  try {
    cap = await client.readContract({ address: vault, abi: vaultAbi, functionName: "launchCap" });
  } catch {
    return undefined; // an older vault
  }
  if (cap === 0n) return undefined;
  const [tokens, held] = await Promise.all([
    client.readContract({ address: vault, abi: vaultAbi, functionName: "launchTokens" }),
    client.readContract({ address: vault, abi: vaultAbi, functionName: "launchHeld" }),
  ]);
  return { cap, tokens: tokens.map((t) => getAddress(t)), held };
}

/** Dollars with 18 decimals as text: "$500", "$499.50". */
export function dollars(v: bigint): string {
  const cents = v / 10n ** 16n;
  const whole = cents / 100n;
  const rest = cents % 100n;
  const w = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return rest === 0n ? `$${w}` : `$${w}.${rest.toString().padStart(2, "0")}`;
}

/** An amount of a token with `decimals`, in dollars with 18 decimals (one dollar a token). */
export function toDollars(value: bigint, decimals: number): bigint {
  return value * 10n ** BigInt(18 - decimals);
}

/** Why a deposit would be a mistake under the vault's launch cap, or undefined if it's fine. */
export function launchDepositProblem(
  launch: LaunchView | undefined,
  token: Address,
  value: bigint,
  decimals: number,
  symbols: Record<Address, string> = {},
): string | undefined {
  if (!launch) return undefined;
  const names = launch.tokens.map((t) => symbols[t] ?? short(t)).join(", ");
  if (!launch.tokens.includes(getAddress(token))) {
    return `While the launch cap applies, agents can only use ${names}. This token would sit in the vault unused, so nothing was sent.`;
  }
  const after = launch.held + toDollars(value, decimals);
  if (after <= launch.cap) return undefined;
  const room = launch.held >= launch.cap ? 0n : launch.cap - launch.held;
  return `That would put ${dollars(after)} in the vault, over its ${dollars(launch.cap)} launch cap, and agents would stop spending. You can add up to ${dollars(room)}, so nothing was sent.`;
}

export function cleanSymbol(s: string) {
  return s.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 12) || "token";
}

export async function loadVault(
  client: PublicClient,
  vault: Address,
  createdBlock: bigint,
  extraTokens: Address[] = [],
  knownCalls: KnownCall[] = [],
): Promise<VaultView> {
  const read = <N extends "owner" | "pqKeyHash" | "withdrawTo" | "guardian" | "paused" | "nonce">(functionName: N) =>
    client.readContract({ address: vault, abi: vaultAbi, functionName } as never) as Promise<never>;
  const latest = await client.getBlock();
  const [owner, pqKeyHash, withdrawTo, guardian, paused, nonce, rec] = await Promise.all([
    read("owner") as Promise<Address>,
    read("pqKeyHash") as Promise<Hex>,
    read("withdrawTo") as Promise<Address>,
    read("guardian") as Promise<Address>,
    read("paused") as Promise<boolean>,
    read("nonce") as Promise<bigint>,
    client.readContract({ address: vault, abi: vaultAbi, functionName: "recovery" }) as Promise<
      readonly [number, bigint, Hex]
    >,
  ]);

  const raw = await getLogsSafe(
    (fromBlock, toBlock) => client.getLogs({ address: vault, fromBlock, toBlock }),
    createdBlock,
    latest.number,
  );
  const logs = parseEventLogs({ abi: vaultAbi, logs: raw });

  const agentSet = new Set<Address>();
  const pairs = new Map<string, { agent: Address; token: Address }>();
  const recipients = new Set<Address>();
  const calls = new Map<string, { target: Address; selector: Hex }>();
  const launch = await vaultLaunch(client, vault);
  const tokens = new Set<Address>([...extraTokens, ...(launch?.tokens ?? [])].map((t) => getAddress(t)));
  const queuedEvents: { id: Hex; nonce: bigint; eta: number; action: Hex }[] = [];
  const pays: (Omit<PaymentView, "time"> & { block: bigint })[] = [];

  for (const l of logs) {
    const a = l.args as Record<string, unknown>;
    switch (l.eventName) {
      case "AgentSet":
      case "AgentRevoked":
        agentSet.add(getAddress(a.agent as Address));
        break;
      case "TokenLimitSet": {
        const agent = getAddress(a.agent as Address);
        const token = getAddress(a.token as Address);
        agentSet.add(agent);
        tokens.add(token);
        pairs.set(`${agent}|${token}`, { agent, token });
        break;
      }
      case "RecipientAllowed":
        recipients.add(getAddress(a.recipient as Address));
        break;
      case "CallAllowed": {
        const target = getAddress(a.target as Address);
        calls.set(`${target}|${a.selector}`, { target, selector: a.selector as Hex });
        break;
      }
      case "ActionQueued":
        queuedEvents.push({ id: a.id as Hex, nonce: a.nonce as bigint, eta: Number(a.eta), action: a.action as Hex });
        break;
      case "Withdrawn":
        tokens.add(getAddress(a.token as Address));
        break;
      case "AgentPaid":
        tokens.add(getAddress(a.token as Address));
        pays.push({
          block: l.blockNumber,
          agent: getAddress(a.agent as Address),
          token: getAddress(a.token as Address),
          amount: a.amount as bigint,
          to: getAddress(a.to as Address),
          kind: "direct",
          txHash: l.transactionHash,
        });
        break;
      case "AgentCalled":
        if ((a.spent as bigint) > 0n) {
          tokens.add(getAddress(a.token as Address));
          pays.push({
            block: l.blockNumber,
            agent: getAddress(a.agent as Address),
            token: getAddress(a.token as Address),
            amount: a.spent as bigint,
            to: getAddress(a.target as Address),
            kind: "through contract",
            txHash: l.transactionHash,
          });
        }
        break;
    }
  }

  const tokenInfos: Record<Address, TokenInfo> = {};
  await Promise.all([...tokens].map(async (t) => (tokenInfos[t] = await tokenInfo(client, t, vault))));

  const agents = await Promise.all(
    [...agentSet].map(async (address): Promise<AgentView> => {
      const [active, expiry] = await client.readContract({
        address: vault,
        abi: vaultAbi,
        functionName: "agents",
        args: [address],
      });
      const limits = await Promise.all(
        [...pairs.values()]
          .filter((p) => p.agent === address)
          .map(async ({ token }) => {
            const [[perPayment, perDay], available] = await Promise.all([
              client.readContract({ address: vault, abi: vaultAbi, functionName: "limits", args: [address, token] }),
              client.readContract({ address: vault, abi: vaultAbi, functionName: "available", args: [address, token] }),
            ]);
            return { token, perPayment, perDay, available };
          }),
      );
      return { address, active, expiry: Number(expiry), limits };
    }),
  );

  const stillAllowed = await Promise.all(
    [...recipients].map(async (r) =>
      (await client.readContract({ address: vault, abi: vaultAbi, functionName: "allowedRecipients", args: [r] }))
        ? r
        : undefined,
    ),
  );
  const callsAllowed = await Promise.all(
    [...calls.values()].map(async (c) => {
      const allowed = await client.readContract({
        address: vault,
        abi: vaultAbi,
        functionName: "allowedCalls",
        args: [c.target, c.selector],
      });
      if (!allowed) return undefined;
      let refundArgument: number | undefined;
      try {
        refundArgument = await client.readContract({
          address: vault,
          abi: vaultAbi,
          functionName: "refundArgument",
          args: [c.target, c.selector],
        });
      } catch {
        refundArgument = undefined; // an older vault without the refund check
      }
      return { ...c, refundArgument };
    }),
  );

  const queued: QueuedView[] = [];
  for (const q of queuedEvents) {
    const [eta] = await client.readContract({ address: vault, abi: vaultAbi, functionName: "queued", args: [q.id] });
    if (eta !== 0n) queued.push({ ...q, what: describeAction(q.action, tokenInfos, knownCalls) });
  }

  // Newest 20 payments, with their block times.
  const recent = pays.slice(-20).reverse();
  const times = new Map<bigint, number>();
  for (const b of new Set(recent.map((p) => p.block))) {
    times.set(b, Number((await client.getBlock({ blockNumber: b })).timestamp));
  }

  const kinds = ["none", "post-quantum key", "wallet"] as const;
  return {
    address: vault,
    owner: getAddress(owner),
    pqKeyHash,
    withdrawTo: getAddress(withdrawTo),
    guardian: getAddress(guardian),
    paused,
    nonce,
    recovery: { kind: kinds[Number(rec[0])] ?? "none", eta: Number(rec[1]), value: rec[2] },
    agents: agents.sort((x, y) => Number(y.active) - Number(x.active)),
    recipients: stillAllowed.filter((r): r is Address => !!r),
    calls: callsAllowed.filter((c): c is NonNullable<typeof c> => !!c),
    queued: queued.sort((x, y) => x.eta - y.eta),
    payments: recent.map(({ block, ...p }) => ({ ...p, time: times.get(block) ?? 0 })),
    tokens: tokenInfos,
    launch,
    createdBlock,
    now: Number(latest.timestamp),
  };
}

export function short(a: string) {
  return `${a.slice(0, 6)}…${a.slice(-4)}`;
}

export function amount(v: bigint, token: Address, tokens: Record<Address, TokenInfo>) {
  const t = tokens[getAddress(token)];
  return t ? `${formatUnits(v, t.decimals)} ${t.symbol}` : `${v} (raw units)`;
}

/** The page's name for a contract function, if it knows it. */
export function knownCall(calls: KnownCall[] | undefined, target: string, selector: string): KnownCall | undefined {
  return calls?.find((c) => c.target.toLowerCase() === target.toLowerCase() && c.selector.toLowerCase() === selector.toLowerCase());
}

/** A plain description of a setting change, for the list of changes waiting 48 hours. */
/** Waiting changes that would give `agent` back its access or more budget: setAgent and
 *  setTokenLimit for it. Vaults from factories before VERSION 6 still run these after the agent
 *  is revoked, so revoking an agent should cancel them too. */
export function queuedForAgent(queued: QueuedView[], agent: string): QueuedView[] {
  const who = agent.toLowerCase();
  return queued.filter((q) => {
    try {
      const d = decodeFunctionData({ abi: vaultAbi, data: q.action });
      if (d.functionName !== "setAgent" && d.functionName !== "setTokenLimit") return false;
      return String((d.args ?? [])[0]).toLowerCase() === who;
    } catch {
      return false;
    }
  });
}

export function describeAction(action: Hex, tokens: Record<Address, TokenInfo>, knownCalls: KnownCall[] = []): string {
  let d;
  try {
    d = decodeFunctionData({ abi: vaultAbi, data: action });
  } catch {
    return "A change this page can't read";
  }
  const a = (d.args ?? []) as readonly unknown[];
  switch (d.functionName) {
    case "setAgent":
      return `Add agent ${short(a[0] as string)} until ${new Date(Number(a[1]) * 1000).toISOString().slice(0, 10)}`;
    case "setTokenLimit":
      return `Limit agent ${short(a[0] as string)} to ${amount(a[2] as bigint, a[1] as Address, tokens)} a payment and ${amount(a[3] as bigint, a[1] as Address, tokens)} a day`;
    case "setRecipientAllowed":
      return `${a[1] ? "Approve" : "Remove"} wallet ${short(a[0] as string)}`;
    case "setCallAllowed": {
      const k = knownCall(knownCalls, a[0] as string, a[1] as string);
      if (k) return `${a[2] ? "Let agents use" : "Stop agents using"} ${k.name}`;
      return `${a[2] ? "Approve" : "Remove"} contract ${short(a[0] as string)} function ${a[1] as string}`;
    }
    case "setRefundArgument": {
      const k = knownCall(knownCalls, a[0] as string, a[1] as string);
      const name = k ? k.name : `contract ${short(a[0] as string)} function ${a[1] as string}`;
      return Number(a[2]) === 0
        ? `Stop checking who ${name} refunds`
        : `Check that ${name} refunds only the vault or you`;
    }
    case "setGuardian":
      return `Set the guardian to ${short(a[0] as string)}`;
    case "setWithdrawTo":
      return `Send withdrawals to ${short(a[0] as string)}`;
    case "setOwner":
      return `Make ${short(a[0] as string)} the owner wallet`;
    case "setPqKey":
      return "Change the post-quantum key";
    case "setPrivateRecipientsRoot":
      return "Change the private payout list";
    case "withdraw":
      return `Withdraw ${amount(a[1] as bigint, a[0] as Address, tokens)}`;
    case "unpause":
      return "Unpause";
    case "revokeAgent":
      return `Revoke agent ${short(a[0] as string)}`;
    default:
      return d.functionName;
  }
}

/** "in 47 h 59 min", rounded up to the minute so it never reads "60 min". */
export function waitText(seconds: number): string {
  if (seconds <= 0) return "now";
  const mins = Math.ceil(seconds / 60);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (mins > 48 * 60) return `in ${Math.round(mins / 1440)} days`;
  if (h > 0) return m ? `in ${h} h ${m} min` : `in ${h} h`;
  return `in ${m} min`;
}

/**
 * Whether saving a budget must (re)set the agent itself. Changing only an active agent's limits
 * keeps its end date when the form's date is within a day of it, so the save doesn't also queue
 * a 48-hour "extend the agent" change for a few minutes' difference.
 */
export function agentNeedsSet(existing: Pick<AgentView, "active" | "expiry"> | undefined, expiry: bigint): boolean {
  if (!existing?.active) return true;
  const diff = Number(expiry) - existing.expiry;
  return Math.abs(diff) >= 86_400;
}
