// Agent-side tools for an AgentBudgetVault: read the budget, pay an approved wallet, call an
// approved contract, and turn a bridge or swap build into one vault call.
//
// Every check here is also enforced on-chain. The checks run first so an agent gets a plain
// reason instead of a failed transaction.

import {
  type Account,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type Transport,
  type WalletClient,
  decodeFunctionData,
  encodeAbiParameters,
  erc20Abi,
  getAddress,
  isHex,
  keccak256,
  size,
  slice,
  stringToHex,
  zeroHash,
} from "viem";
import { vaultAbi } from "./abi.ts";

export type Agent = WalletClient<Transport, Chain | undefined, Account>;

export class VaultRuleError extends Error {
  readonly rule: string;
  constructor(rule: string, message: string) {
    super(message);
    this.rule = rule;
    this.name = "VaultRuleError";
  }
}

export interface Budget {
  vault: Address;
  agent: Address;
  token: Address;
  /** False if the agent was never added or was revoked. */
  active: boolean;
  /** Unix seconds. */
  expiresAt: number;
  expired: boolean;
  paused: boolean;
  perPayment: bigint;
  perDay: bigint;
  /** What the agent can spend right now; refills over 24 hours. */
  available: bigint;
  vaultBalance: bigint;
  decimals: number;
  symbol: string;
  /** AssetClaw's launch cap in dollars (18 decimals), or 0 when the vault has none. */
  launchCap: bigint;
  /** Dollars of launch stablecoins the vault holds now (18 decimals). */
  launchHeld: bigint;
}

/** Reads a vault's launch cap. Vaults made before the cap have no such function and get 0. */
async function readLaunch(client: PublicClient, vault: Address): Promise<{ cap: bigint; held: bigint }> {
  try {
    const cap = await client.readContract({ address: vault, abi: vaultAbi, functionName: "launchCap" });
    if (cap === 0n) return { cap, held: 0n };
    const held = await client.readContract({ address: vault, abi: vaultAbi, functionName: "launchHeld" });
    return { cap, held };
  } catch {
    return { cap: 0n, held: 0n };
  }
}

export async function readBudget(
  client: PublicClient,
  vault: Address,
  agent: Address,
  token: Address,
): Promise<Budget> {
  const v = { address: vault, abi: vaultAbi } as const;
  const t = { address: token, abi: erc20Abi } as const;
  const [agentInfo, limits, available, paused, vaultBalance, decimals, symbol, block, launch] = await Promise.all([
    client.readContract({ ...v, functionName: "agents", args: [agent] }),
    client.readContract({ ...v, functionName: "limits", args: [agent, token] }),
    client.readContract({ ...v, functionName: "available", args: [agent, token] }),
    client.readContract({ ...v, functionName: "paused" }),
    client.readContract({ ...t, functionName: "balanceOf", args: [vault] }),
    client.readContract({ ...t, functionName: "decimals" }),
    client.readContract({ ...t, functionName: "symbol" }),
    client.getBlock(),
    readLaunch(client, vault),
  ]);
  const [active, expiry] = agentInfo;
  const [perPayment, perDay] = limits;
  return {
    vault,
    agent,
    token,
    active,
    expiresAt: Number(expiry),
    expired: BigInt(expiry) <= block.timestamp,
    paused,
    perPayment,
    perDay,
    available,
    vaultBalance,
    decimals,
    symbol,
    launchCap: launch.cap,
    launchHeld: launch.held,
  };
}

export function checkBudget(b: Budget, amount: bigint) {
  if (amount <= 0n) throw new VaultRuleError("amount", "The amount must be more than zero.");
  if (b.paused) throw new VaultRuleError("paused", "The owner has paused this vault.");
  if (!b.active) throw new VaultRuleError("agent", "This key is not an active agent on the vault.");
  if (b.expired) throw new VaultRuleError("expired", "This agent's access has expired.");
  if (b.perDay === 0n) throw new VaultRuleError("token", `${b.symbol} is not on this agent's list.`);
  if (amount > b.perPayment)
    throw new VaultRuleError("perPayment", `That is over the cap of ${b.perPayment} per payment (smallest units).`);
  if (amount > b.available)
    throw new VaultRuleError("perDay", `Only ${b.available} is left in today's budget (smallest units).`);
  if (amount > b.vaultBalance) throw new VaultRuleError("balance", "The vault doesn't hold enough of this token.");
  if (b.launchCap !== 0n && b.launchHeld > b.launchCap)
    throw new VaultRuleError(
      "launchCap",
      "The vault holds more than its launch cap, so agents can't spend until the owner withdraws the extra.",
    );
}

export interface PayRequest {
  vault: Address;
  token: Address;
  to: Address;
  amount: bigint;
}

/** Pays an approved wallet from the vault. Returns the transaction hash once mined. */
export async function pay(client: PublicClient, agent: Agent, req: PayRequest): Promise<Hex> {
  const b = await readBudget(client, req.vault, agent.account.address, req.token);
  checkBudget(b, req.amount);
  const allowed = await client.readContract({
    address: req.vault,
    abi: vaultAbi,
    functionName: "allowedRecipients",
    args: [req.to],
  });
  if (!allowed) throw new VaultRuleError("recipient", `${req.to} is not on the owner's list of wallets.`);
  const { request } = await client.simulateContract({
    account: agent.account,
    address: req.vault,
    abi: vaultAbi,
    functionName: "pay",
    args: [req.token, req.to, req.amount],
  });
  const hash = await agent.writeContract(request);
  await client.waitForTransactionReceipt({ hash });
  return hash;
}

export interface CallRequest {
  vault: Address;
  token: Address;
  /** The most the target may pull; the vault approves exactly this and resets it after. */
  amount: bigint;
  target: Address;
  data: Hex;
  /** Kept on-chain with the call so the owner can audit it, for example privatePayoutRef(). */
  ref?: Hex;
}

/** Calls an approved contract and function, such as a bridge router. Returns the transaction hash. */
export async function callContract(client: PublicClient, agent: Agent, req: CallRequest): Promise<Hex> {
  const b = await readBudget(client, req.vault, agent.account.address, req.token);
  checkBudget(b, req.amount);
  if (size(req.data) < 4) throw new VaultRuleError("call", "The call data has no function selector.");
  const selector = slice(req.data, 0, 4);
  if (getAddress(req.target) === getAddress(req.token) || getAddress(req.target) === getAddress(req.vault))
    throw new VaultRuleError("call", "The vault never calls the token or itself.");
  const allowed = await client.readContract({
    address: req.vault,
    abi: vaultAbi,
    functionName: "allowedCalls",
    args: [req.target, selector],
  });
  if (!allowed)
    throw new VaultRuleError("call", `Function ${selector} on ${req.target} is not on the owner's list of calls.`);
  const { request } = await client.simulateContract({
    account: agent.account,
    address: req.vault,
    abi: vaultAbi,
    functionName: "execute",
    args: [req.token, req.amount, req.target, req.data, req.ref ?? zeroHash],
  });
  const hash = await agent.writeContract(request);
  await client.waitForTransactionReceipt({ hash });
  return hash;
}

export interface BuildStep {
  to: Address;
  data: Hex;
  value?: bigint | string | number;
}

/**
 * Turns the steps of a bridge or swap build that a wallet would send (an ERC-20 approve, then
 * the call) into one vault call. The vault does the approve itself, so the approve step is dropped.
 */
export function fromBuild(steps: BuildStep[]): Omit<CallRequest, "vault" | "ref"> {
  const withValue = steps.find((s) => s.value !== undefined && BigInt(s.value) !== 0n);
  if (withValue) throw new VaultRuleError("build", "This build sends ETH, and the vault only spends tokens.");

  const approvals: { token: Address; spender: Address; amount: bigint }[] = [];
  const calls: BuildStep[] = [];
  for (const s of steps) {
    let decoded: ReturnType<typeof decodeFunctionData<typeof erc20Abi>> | undefined;
    try {
      decoded = decodeFunctionData({ abi: erc20Abi, data: s.data });
    } catch {
      decoded = undefined;
    }
    if (decoded?.functionName === "approve") {
      const [spender, amount] = decoded.args as [Address, bigint];
      approvals.push({ token: getAddress(s.to), spender: getAddress(spender), amount });
    } else {
      calls.push(s);
    }
  }
  if (approvals.length !== 1 || calls.length !== 1)
    throw new VaultRuleError(
      "build",
      `Expected one token approval and one call, got ${approvals.length} approvals and ${calls.length} calls.`,
    );
  const [approval] = approvals;
  const [call] = calls;
  if (approval.spender !== getAddress(call.to))
    throw new VaultRuleError(
      "build",
      "This build approves a different contract from the one it calls; the vault only approves the contract it calls.",
    );
  return { token: approval.token, amount: approval.amount, target: getAddress(call.to), data: call.data };
}

/** The ref for a private payout: keccak256(orderId, recipientsRoot). A non-hex order id is hashed first. */
export function privatePayoutRef(orderId: string, recipientsRoot: Hex): Hex {
  const id = isHex(orderId) && size(orderId) === 32 ? orderId : keccak256(stringToHex(orderId));
  return keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }], [id, recipientsRoot]));
}
