// Agent-side tools for a vault linked into a shared daily budget across chains (factory VERSION 5,
// ../../vault/contracts/shared). While a vault is linked, an agent can't pay or call directly: it
// asks, the vault holds the amount, and the answer from the ledger on Reactive Network arrives a
// few seconds later in a separate transaction, which makes the payment or call.
//
// As in vault.ts, every check here is also enforced on-chain, and runs first so an agent gets a
// plain reason instead of a failed transaction.

import { type Address, type Hex, type PublicClient, getAddress, parseEventLogs, size, slice, zeroHash } from "viem";
import { sharedVaultAbi } from "./abi.ts";
import { type Agent, type CallRequest, type PayRequest, VaultRuleError, checkBudget, readBudget } from "./vault.ts";

export interface SharedState {
  /** True when the owner linked the vault; agents must then use the shared requests. */
  linked: boolean;
  /** The vault's shared daily cap in dollars with 18 decimals (0 when not linked). */
  capUsd: bigint;
  /** The owner wallet whose vaults share the budget. */
  group: Address;
  hub: Address;
  /** The dollar stablecoins the shared budget counts. */
  tokens: Address[];
}

/** Reads a vault's shared-budget settings, or undefined for vaults made before factory VERSION 5. */
export async function readShared(client: PublicClient, vault: Address): Promise<SharedState | undefined> {
  const v = { address: vault, abi: sharedVaultAbi } as const;
  try {
    const [capUsd, group, hub, tokens] = await Promise.all([
      client.readContract({ ...v, functionName: "sharedCapUsd" }),
      client.readContract({ ...v, functionName: "sharedGroup" }),
      client.readContract({ ...v, functionName: "sharedHub" }),
      client.readContract({ ...v, functionName: "sharedTokens" }),
    ]);
    return { linked: capUsd !== 0n, capUsd, group: getAddress(group), hub: getAddress(hub), tokens: tokens.map((t) => getAddress(t)) };
  } catch {
    return undefined;
  }
}

/** True when the vault is linked into a shared budget, so pay and execute go through requests. */
export async function isLinked(client: PublicClient, vault: Address): Promise<boolean> {
  return (await readShared(client, vault))?.linked ?? false;
}

export interface SharedRequest {
  /** The vault's request id. */
  id: bigint;
  /** The agent's request transaction. */
  hash: Hex;
  /** The block it landed in, to look for the answer from there. */
  blockNumber: bigint;
}

async function linkedState(client: PublicClient, vault: Address, token: Address): Promise<SharedState> {
  const s = await readShared(client, vault);
  if (!s?.linked) throw new VaultRuleError("shared", "This vault isn't linked into a shared budget; pay or call directly.");
  if (!s.tokens.includes(getAddress(token)))
    throw new VaultRuleError("token", `${token} isn't one of the stablecoins the shared budget counts.`);
  return s;
}

async function sent(client: PublicClient, vault: Address, hash: Hex): Promise<SharedRequest> {
  const receipt = await client.waitForTransactionReceipt({ hash });
  const [log] = parseEventLogs({ abi: sharedVaultAbi, logs: receipt.logs, eventName: "SharedSpendRequested" }).filter(
    (l) => getAddress(l.address) === getAddress(vault),
  );
  if (!log) throw new Error("The request went through but its id wasn't in the receipt.");
  return { id: log.args.id, hash, blockNumber: receipt.blockNumber };
}

/** Asks to pay an approved wallet from a linked vault. The payment happens when the ledger says yes. */
export async function sharedPay(client: PublicClient, agent: Agent, req: PayRequest): Promise<SharedRequest> {
  await linkedState(client, req.vault, req.token);
  checkBudget(await readBudget(client, req.vault, agent.account.address, req.token), req.amount);
  const allowed = await client.readContract({
    address: req.vault,
    abi: sharedVaultAbi,
    functionName: "allowedRecipients",
    args: [req.to],
  });
  if (!allowed) throw new VaultRuleError("recipient", `${req.to} is not on the owner's list of wallets.`);
  const { request } = await client.simulateContract({
    account: agent.account,
    address: req.vault,
    abi: sharedVaultAbi,
    functionName: "requestSharedPay",
    args: [req.token, req.to, req.amount],
  });
  return sent(client, req.vault, await agent.writeContract(request));
}

/** Asks to call an approved contract from a linked vault, with the same call data as callContract. */
export async function sharedCall(client: PublicClient, agent: Agent, req: CallRequest): Promise<SharedRequest> {
  await linkedState(client, req.vault, req.token);
  checkBudget(await readBudget(client, req.vault, agent.account.address, req.token), req.amount);
  if (size(req.data) < 4) throw new VaultRuleError("call", "The call data has no function selector.");
  const selector = slice(req.data, 0, 4);
  if (getAddress(req.target) === getAddress(req.token) || getAddress(req.target) === getAddress(req.vault))
    throw new VaultRuleError("call", "The vault never calls the token or itself.");
  const allowed = await client.readContract({
    address: req.vault,
    abi: sharedVaultAbi,
    functionName: "allowedCalls",
    args: [req.target, selector],
  });
  if (!allowed)
    throw new VaultRuleError("call", `Function ${selector} on ${req.target} is not on the owner's list of calls.`);
  const { request } = await client.simulateContract({
    account: agent.account,
    address: req.vault,
    abi: sharedVaultAbi,
    functionName: "requestSharedExecute",
    args: [req.token, req.amount, req.target, req.data, req.ref ?? zeroHash],
  });
  return sent(client, req.vault, await agent.writeContract(request));
}

export type SharedOutcome = "done" | "refused" | "failed" | "expired" | "waiting";

export interface SharedAnswer {
  outcome: SharedOutcome;
  /** The transaction that carried the answer (Reactive's callback), if there is one yet. */
  hash?: Hex;
  /** What the vault spent, for "done". */
  spent?: bigint;
  /** Seconds from the request's block to the answer's block. */
  seconds?: number;
}

const ANSWER_EVENTS = {
  SharedSpendDone: "done",
  SharedSpendRefused: "refused",
  SharedSpendFailed: "failed",
  SharedSpendExpired: "expired",
} as const;

/**
 * Waits for the ledger's answer to a request: "done" (paid or called), "refused" (over the
 * shared cap), "failed" (the vault's own rules changed before the answer), "expired", or
 * "waiting" if nothing came within `timeoutMs`.
 */
export async function waitForSharedAnswer(
  client: PublicClient,
  vault: Address,
  req: SharedRequest,
  opts: { timeoutMs?: number; pollMs?: number } = {},
): Promise<SharedAnswer> {
  const deadline = Date.now() + (opts.timeoutMs ?? 120_000);
  const pollMs = opts.pollMs ?? 2_000;
  for (;;) {
    const pending = await client.readContract({
      address: vault,
      abi: sharedVaultAbi,
      functionName: "sharedSpend",
      args: [req.id],
    });
    if (pending.kind === 0) {
      const logs = await client.getContractEvents({ address: vault, abi: sharedVaultAbi, fromBlock: req.blockNumber });
      for (const log of logs) {
        const outcome = (ANSWER_EVENTS as Record<string, SharedOutcome | undefined>)[log.eventName];
        const args = log.args as { id?: bigint; spent?: bigint };
        if (!outcome || args.id !== req.id) continue;
        const [asked, answered] = await Promise.all([
          client.getBlock({ blockNumber: req.blockNumber }),
          client.getBlock({ blockNumber: log.blockNumber }),
        ]);
        return {
          outcome,
          hash: log.transactionHash,
          spent: args.spent,
          seconds: Number(answered.timestamp - asked.timestamp),
        };
      }
    }
    if (Date.now() >= deadline) return { outcome: "waiting" };
    await new Promise((r) => setTimeout(r, pollMs));
  }
}
