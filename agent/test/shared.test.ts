// End-to-end tests of the agent tools for a vault linked into a shared daily budget (factory
// VERSION 5), on Hardhat's in-process chain. A test key stands in for Reactive's callback proxy
// and delivers the ledger's answers by hand; the ledger itself is tested in
// ../../vault/test/SharedBudget.t.sol. Run `npx hardhat build` in ../vault first.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
  createPublicClient,
  createWalletClient,
  custom,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  keccak256,
  stringToHex,
  zeroAddress,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hardhat } from "viem/chains";
import { sharedFactoryAbi, sharedHubAbi, sharedVaultAbi } from "../src/abi.ts";
import { createServer } from "../src/mcp.ts";
import { isLinked, readShared, sharedPay, waitForSharedAnswer } from "../src/shared.ts";
import { type Agent, pay, readBudget } from "../src/vault.ts";

const vaultDir = fileURLToPath(new URL("../../vault/", import.meta.url));
// Hardhat's public test keys.
const keys = {
  owner: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  agent: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  proxy: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdfc365a",
} as const;
const alice = "0x00000000000000000000000000000000000a11ce" as Address;
const LEDGER = "0x00000000000000000000000000000000001ed6e2" as Address;
const USDC = (n: number) => BigInt(Math.round(n * 1e6));

function artifact(rel: string) {
  const j = JSON.parse(fs.readFileSync(path.join(vaultDir, "artifacts", rel), "utf8"));
  return { abi: j.abi as Abi, bytecode: j.bytecode as Hex };
}

let client: PublicClient;
let owner: Agent;
let agent: Agent;
let proxy: Agent;
let hub: Address;
let vault: Address;
let usdc: Address;

async function deploy(who: Agent, a: { abi: Abi; bytecode: Hex }, args: unknown[] = []) {
  const hash = await who.deployContract({ abi: a.abi, bytecode: a.bytecode, args } as never);
  const r = await client.waitForTransactionReceipt({ hash });
  return r.contractAddress as Address;
}

async function send(who: Agent, address: Address, abi: Abi, functionName: string, args: unknown[]) {
  const hash = await who.writeContract({ address, abi, functionName, args } as never);
  return client.waitForTransactionReceipt({ hash });
}

/** What Reactive's proxy does with the ledger's answer: the ledger's address goes first. */
const answer = (id: bigint, approved: boolean) =>
  send(proxy, hub, sharedHubAbi as Abi, "decide", [LEDGER, vault, id, approved]);

const balanceOf = (who: Address) => client.readContract({ address: usdc, abi: erc20Abi, functionName: "balanceOf", args: [who] });

before(async () => {
  process.chdir(vaultDir);
  const hhEntry = pathToFileURL(path.join(vaultDir, "node_modules/hardhat/dist/src/index.js")).href;
  const { default: hre } = await import(hhEntry);
  const connection = await hre.network.connect();
  const rpc = connection.provider;
  const transport = custom(rpc);
  client = createPublicClient({ chain: hardhat, transport }) as PublicClient;
  const wallet = (k: Hex) => createWalletClient({ chain: hardhat, transport, account: privateKeyToAccount(k) });
  owner = wallet(keys.owner);
  agent = wallet(keys.agent);
  proxy = wallet(keys.proxy);
  for (const w of [owner, agent, proxy])
    await rpc.request({ method: "hardhat_setBalance", params: [w.account.address, "0x56BC75E2D63100000"] });

  const mocks = "test/mocks/Mocks.sol";
  const verifier = await deploy(owner, artifact(`${mocks}/MockPqVerifier.json`));
  const token = artifact(`${mocks}/MockToken.json`);
  usdc = await deploy(owner, token, ["USD Coin", "USDC"]);
  hub = await deploy(owner, artifact("contracts/shared/SharedBudgetHub.sol/SharedBudgetHub.json"), [proxy.account.address, LEDGER]);
  const factory = await deploy(
    owner,
    artifact("contracts/shared/SharedBudgetVaultFactory.sol/SharedBudgetVaultFactory.json"),
    [verifier, 0n, [], hub, [usdc]],
  );
  await send(owner, hub, sharedHubAbi as Abi, "bindFactory", [factory]);

  const block = await client.getBlock();
  const enc = (functionName: string, args: unknown[]) => encodeFunctionData({ abi: sharedVaultAbi as Abi, functionName, args });
  const setup = [
    enc("setAgent", [agent.account.address, block.timestamp + 30n * 86400n]),
    enc("setTokenLimit", [agent.account.address, usdc, USDC(100), USDC(300)]),
    enc("setRecipientAllowed", [alice, true]),
    enc("setSharedBudget", [500n * 10n ** 18n]),
  ];
  await send(owner, factory, sharedFactoryAbi as Abi, "createVaultWithSetup", [
    keccak256(stringToHex("stand-in key")),
    owner.account.address,
    zeroAddress,
    setup,
  ]);
  vault = (await client.readContract({
    address: factory,
    abi: sharedFactoryAbi,
    functionName: "vaultOf",
    args: [owner.account.address],
  })) as Address;
  await send(owner, usdc, token.abi, "mint", [vault, USDC(1_000)]);
});

after(() => {
  process.chdir(path.dirname(fileURLToPath(import.meta.url)));
});

describe("shared budget tools", () => {
  it("reads the link", async () => {
    const s = await readShared(client, vault);
    assert.ok(s);
    assert.equal(s.linked, true);
    assert.equal(s.capUsd, 500n * 10n ** 18n);
    assert.equal(s.group, owner.account.address);
    assert.deepEqual(s.tokens, [getAddress(usdc)]);
    assert.equal(await isLinked(client, vault), true);
  });

  it("can't pay directly while linked", async () => {
    await assert.rejects(pay(client, agent, { vault, token: usdc, to: alice, amount: USDC(1) }));
  });

  it("asks, holds the budget, and pays when the ledger says yes", async () => {
    const req = await sharedPay(client, agent, { vault, token: usdc, to: alice, amount: USDC(40) });
    assert.equal(req.id, 1n);
    const held = await readBudget(client, vault, agent.account.address, usdc);
    assert.ok(held.available <= USDC(260), "the vault holds the amount while it waits");
    assert.equal((await waitForSharedAnswer(client, vault, req, { timeoutMs: 1 })).outcome, "waiting");
    await answer(req.id, true);
    const a = await waitForSharedAnswer(client, vault, req, { timeoutMs: 5_000, pollMs: 100 });
    assert.equal(a.outcome, "done");
    assert.equal(a.spent, USDC(40));
    assert.equal(await balanceOf(alice), USDC(40));
  });

  it("gives the budget back when the ledger says no", async () => {
    const before = await readBudget(client, vault, agent.account.address, usdc);
    const req = await sharedPay(client, agent, { vault, token: usdc, to: alice, amount: USDC(50) });
    await answer(req.id, false);
    const a = await waitForSharedAnswer(client, vault, req, { timeoutMs: 5_000, pollMs: 100 });
    assert.equal(a.outcome, "refused");
    assert.equal(await balanceOf(alice), USDC(40));
    const afterB = await readBudget(client, vault, agent.account.address, usdc);
    assert.ok(afterB.available >= before.available, "budget back");
  });

  it("refuses a token the shared budget doesn't count", async () => {
    await assert.rejects(sharedPay(client, agent, { vault, token: alice, to: alice, amount: 1n }), { rule: "token" });
  });

  it("vault_pay waits for the answer through the MCP server", async () => {
    const server = createServer({ client, agent, vault });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const mcp = new Client({ name: "test", version: "0" });
    await mcp.connect(b);

    const call = mcp.callTool({ name: "vault_pay", arguments: { token: usdc, to: alice, amount: "10" } });
    // Play the ledger: wait for request 3, then approve it.
    for (let i = 0; i < 100; i++) {
      const p = await client.readContract({ address: vault, abi: sharedVaultAbi, functionName: "sharedSpend", args: [3n] });
      if (p.kind !== 0) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    await answer(3n, true);
    const r = await call;
    const text = (r.content as { text: string }[])[0].text;
    assert.ok(!r.isError, text);
    assert.match(text, /went through: the shared budget approved it/);
    assert.equal(await balanceOf(alice), USDC(50));

    const budget = await mcp.callTool({ name: "vault_budget", arguments: { token: usdc } });
    const body = JSON.parse((budget.content as { text: string }[])[0].text);
    assert.equal(body.sharedBudget.linked, true);
    assert.equal(body.sharedBudget.capPerDayUsd, "500");
  });
});
