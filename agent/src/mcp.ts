#!/usr/bin/env node
// MCP server that lets an AI agent spend from an AgentBudgetVault inside its limits.
//
// Configuration comes from the environment:
//   VAULT_ADDRESS      the vault
//   RPC_URL            an RPC for the chain the vault is on
//   AGENT_PRIVATE_KEY  the agent's own key (not the owner's); the vault caps what it can spend
//
// The server holds only the agent key. It cannot change limits, withdraw or add recipients.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  type Address,
  type Hex,
  type PublicClient,
  createPublicClient,
  createWalletClient,
  erc20Abi,
  formatUnits,
  getAddress,
  http,
  parseUnits,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { z } from "zod";
import { type SharedRequest, readShared, sharedCall, sharedPay, waitForSharedAnswer } from "./shared.ts";
import { type Agent, VaultRuleError, callContract, fromBuild, pay, privatePayoutRef, readBudget } from "./vault.ts";

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "an 0x address");
const hex = z.string().regex(/^0x([0-9a-fA-F]{2})*$/, "0x hex data");
const bytes32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/, "32 bytes of 0x hex");
const decimalAmount = z.string().regex(/^\d+(\.\d+)?$/, "an amount like 12.5");

export interface ServerConfig {
  client: PublicClient;
  agent: Agent;
  vault: Address;
}

const text = (s: string) => ({ content: [{ type: "text" as const, text: s }] });
const failure = (s: string) => ({ content: [{ type: "text" as const, text: s }], isError: true });

async function tokenDecimals(client: PublicClient, token: Address) {
  return client.readContract({ address: token, abi: erc20Abi, functionName: "decimals" });
}

async function guarded(fn: () => Promise<string>) {
  try {
    return text(await fn());
  } catch (e) {
    if (e instanceof VaultRuleError) return failure(`Not allowed by the vault: ${e.message}`);
    const msg = e instanceof Error ? (e as { shortMessage?: string }).shortMessage ?? e.message : String(e);
    return failure(`Failed: ${msg}`);
  }
}

/** How long a tool waits for the shared budget's answer before saying it is still waiting. */
const SHARED_WAIT_MS = 90_000;

export function createServer({ client, agent, vault }: ServerConfig): McpServer {
  const server = new McpServer({ name: "agent-budget-vault", version: "0.1.0" });

  /** For a vault linked into a shared budget: waits for the answer and says what happened. */
  async function answer(req: SharedRequest, what: string): Promise<string> {
    const a = await waitForSharedAnswer(client, vault, req, { timeoutMs: SHARED_WAIT_MS });
    const after = a.seconds !== undefined ? ` after ${a.seconds} s` : "";
    switch (a.outcome) {
      case "done":
        return `${what} went through: the shared budget approved it${after}. Request ${req.hash}, answer ${a.hash}`;
      case "refused":
        return `Refused by the shared budget${after}: the owner's vaults on other chains have used too much of today's shared cap. Nothing was spent and the budget is back. Request ${req.hash}`;
      case "failed":
        return `Approved, but the vault's own rules no longer allowed it (for example it was paused), so nothing was spent. Request ${req.hash}, answer ${a.hash}`;
      case "expired":
        return `No answer came within the vault's hour, so the request was given up and nothing was spent. Request ${req.hash}`;
      default:
        return `Asked the shared budget (request id ${req.id}, transaction ${req.hash}). No answer yet; check again with vault_shared_request.`;
    }
  }

  server.registerTool(
    "vault_budget",
    {
      title: "Check budget",
      description:
        "Shows what this agent may spend from the vault in one token: the cap per payment, the daily cap, what is left now (it refills over 24 hours), and whether the vault is paused.",
      inputSchema: { token: address.describe("The token contract") },
      annotations: { readOnlyHint: true },
    },
    ({ token }) =>
      guarded(async () => {
        const b = await readBudget(client, vault, agent.account.address, getAddress(token));
        const shared = await readShared(client, vault);
        const f = (v: bigint) => `${formatUnits(v, b.decimals)} ${b.symbol}`;
        return JSON.stringify(
          {
            vault,
            agent: b.agent,
            token: b.token,
            active: b.active && !b.expired,
            expiresAt: new Date(b.expiresAt * 1000).toISOString(),
            paused: b.paused,
            perPayment: f(b.perPayment),
            perDay: f(b.perDay),
            availableNow: f(b.available),
            vaultBalance: f(b.vaultBalance),
            sharedBudget: shared?.linked
              ? {
                  linked: true,
                  capPerDayUsd: formatUnits(shared.capUsd, 18),
                  note: "Payments and calls wait a few seconds for the shared budget across the owner's chains to approve them.",
                }
              : { linked: false },
          },
          null,
          2,
        );
      }),
  );

  server.registerTool(
    "vault_pay",
    {
      title: "Pay a wallet",
      description:
        "Pays a wallet on the owner's list from the vault. The amount is in whole token units (for example 12.5 USDC). Fails with the reason if it would break a limit.",
      inputSchema: { token: address, to: address.describe("A wallet on the owner's list"), amount: decimalAmount },
      annotations: { destructiveHint: false, idempotentHint: false },
    },
    ({ token, to, amount }) =>
      guarded(async () => {
        const t = getAddress(token);
        const value = parseUnits(amount, await tokenDecimals(client, t));
        const req = { vault, token: t, to: getAddress(to), amount: value };
        if ((await readShared(client, vault))?.linked) {
          return answer(await sharedPay(client, agent, req), `Paying ${amount} to ${getAddress(to)}`);
        }
        const hash = await pay(client, agent, req);
        return `Paid ${amount} to ${getAddress(to)}. Transaction ${hash}`;
      }),
  );

  server.registerTool(
    "vault_call",
    {
      title: "Call an approved contract",
      description:
        "Calls a contract and function on the owner's list, such as a bridge router, letting it pull at most `amount` of the token. The vault approves exactly that, makes the call and resets the approval.",
      inputSchema: {
        token: address,
        amount: decimalAmount.describe("The most the contract may pull, in whole token units"),
        target: address,
        data: hex.describe("The call data"),
        ref: bytes32.optional().describe("Optional reference kept on-chain, such as a private payout ref"),
      },
    },
    ({ token, amount, target, data, ref }) =>
      guarded(async () => {
        const t = getAddress(token);
        const value = parseUnits(amount, await tokenDecimals(client, t));
        const req = {
          vault,
          token: t,
          amount: value,
          target: getAddress(target),
          data: data as Hex,
          ref: ref as Hex | undefined,
        };
        if ((await readShared(client, vault))?.linked) {
          return answer(await sharedCall(client, agent, req), `Calling ${getAddress(target)} with up to ${amount}`);
        }
        const hash = await callContract(client, agent, req);
        return `Called ${getAddress(target)} with up to ${amount}. Transaction ${hash}`;
      }),
  );

  server.registerTool(
    "vault_call_from_build",
    {
      title: "Send a bridge or swap build through the vault",
      description:
        "Takes the steps of a bridge or swap build meant for a wallet (a token approval, then one call), for example from AssetClaw's bridge_build or swap_build with format=calls, and sends them as one vault call.",
      inputSchema: {
        steps: z
          .array(z.object({ to: address, data: hex, value: z.union([z.string(), z.number()]).optional() }))
          .min(2)
          .max(4),
        ref: bytes32.optional(),
      },
    },
    ({ steps, ref }) =>
      guarded(async () => {
        const call = fromBuild(steps.map((s) => ({ to: s.to as Address, data: s.data as Hex, value: s.value })));
        // The build's call data goes through unchanged, so AssetClaw's fee and referral stay in it.
        if ((await readShared(client, vault))?.linked) {
          const req = await sharedCall(client, agent, { vault, ...call, ref: ref as Hex | undefined });
          return answer(req, `The build through ${call.target}, up to ${call.amount} (smallest units),`);
        }
        const hash = await callContract(client, agent, { vault, ...call, ref: ref as Hex | undefined });
        return `Sent the build through the vault: ${call.target}, up to ${call.amount} (smallest units). Transaction ${hash}`;
      }),
  );

  server.registerTool(
    "vault_shared_request",
    {
      title: "Check a shared-budget request",
      description:
        "For a vault linked into a shared budget across chains: says whether a request was paid or called, refused, failed or is still waiting for the shared budget's answer.",
      inputSchema: { id: z.string().regex(/^\d+$/, "the request id"), hash: bytes32.describe("The request's transaction") },
      annotations: { readOnlyHint: true },
    },
    ({ id, hash }) =>
      guarded(async () => {
        const receipt = await client.getTransactionReceipt({ hash: hash as Hex });
        const req = { id: BigInt(id), hash: hash as Hex, blockNumber: receipt.blockNumber };
        return answer(req, `Request ${id}`);
      }),
  );

  server.registerTool(
    "vault_private_payout_ref",
    {
      title: "Make a private payout reference",
      description:
        "Makes the ref to attach to a private payout deposit: keccak256(orderId, recipientsRoot). The owner uses it to check payouts later.",
      inputSchema: { orderId: z.string().min(1), recipientsRoot: bytes32 },
      annotations: { readOnlyHint: true },
    },
    ({ orderId, recipientsRoot }) => guarded(async () => privatePayoutRef(orderId, recipientsRoot as Hex)),
  );

  return server;
}

function fromEnv(): ServerConfig {
  const { VAULT_ADDRESS, RPC_URL, AGENT_PRIVATE_KEY } = process.env;
  if (!VAULT_ADDRESS || !RPC_URL || !AGENT_PRIVATE_KEY)
    throw new Error("Set VAULT_ADDRESS, RPC_URL and AGENT_PRIVATE_KEY.");
  const account = privateKeyToAccount(AGENT_PRIVATE_KEY as Hex);
  const transport = http(RPC_URL);
  return {
    client: createPublicClient({ transport }) as PublicClient,
    agent: createWalletClient({ account, transport }),
    vault: getAddress(VAULT_ADDRESS),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const server = createServer(fromEnv());
  await server.connect(new StdioServerTransport());
}
