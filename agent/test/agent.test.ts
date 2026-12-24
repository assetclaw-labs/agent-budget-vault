// End-to-end tests on Hardhat's in-process chain, using the contracts built in ../vault.
// Run `npx hardhat build` in ../vault first. The keys below are Hardhat's public test keys.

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
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  keccak256,
  stringToHex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hardhat } from "viem/chains";
import { factoryAbi, vaultAbi } from "../src/abi.ts";
import { deployFactoryAndCheck, parseLaunchRules } from "../src/deploy.ts";
import { mainnetConfirmed, mainnetLaunchProblem, pickNetwork } from "../scripts/networks.ts";
import { createServer } from "../src/mcp.ts";
import {
  PQ_CONTEXT,
  actionDigest,
  encodeAction,
  executeQueued,
  mlDsaSigner,
  newPqKey,
  ownerAction,
  verifyOwnerSignature,
} from "../src/owner.ts";
import { type Agent, VaultRuleError, callContract, fromBuild, pay, privatePayoutRef, readBudget } from "../src/vault.ts";

const vaultDir = fileURLToPath(new URL("../../vault/", import.meta.url));
const keys = {
  owner: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  agent: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  other: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdfc365a",
} as const;
const alice = "0x00000000000000000000000000000000000a11ce" as Address;
const mallory = "0x0000000000000000000000000000000000000bad" as Address;
const USDC = (n: number) => BigInt(Math.round(n * 1e6));

function artifact(rel: string) {
  const j = JSON.parse(fs.readFileSync(path.join(vaultDir, "artifacts", rel), "utf8"));
  return { abi: j.abi as Abi, bytecode: j.bytecode as Hex };
}

// The stand-in verifier used in tests accepts keccak256(abi.encode(publicKey, message, context)).
const PK = stringToHex("owner ML-DSA-44 public key (stand-in)");
const mockSign = (digest: Hex): Hex =>
  keccak256(encodeAbiParameters([{ type: "bytes" }, { type: "bytes" }, { type: "bytes" }], [PK, digest, stringToHex(PQ_CONTEXT)]));

let client: PublicClient;
let owner: Agent;
let agent: Agent;
let other: Agent;
let vault: Address;
let usdc: Address;
let router: Address;
let verifier: Address;
let rpc: { request(args: { method: string; params?: unknown[] }): Promise<unknown> };

async function deploy(who: Agent, a: { abi: Abi; bytecode: Hex }, args: unknown[] = []) {
  const hash = await who.deployContract({ abi: a.abi, bytecode: a.bytecode, args } as never);
  const r = await client.waitForTransactionReceipt({ hash });
  return r.contractAddress as Address;
}

async function send(who: Agent, address: Address, abi: Abi, functionName: string, args: unknown[]) {
  const hash = await who.writeContract({ address, abi, functionName, args } as never);
  return client.waitForTransactionReceipt({ hash });
}

async function wait(seconds: number) {
  await rpc.request({ method: "evm_increaseTime", params: [seconds] });
  await rpc.request({ method: "evm_mine", params: [] });
}

const asOwner = (action: Hex) => ownerAction(client, owner, { vault, action, publicKey: PK, sign: mockSign });

before(async () => {
  process.chdir(vaultDir);
  const hhEntry = pathToFileURL(path.join(vaultDir, "node_modules/hardhat/dist/src/index.js")).href;
  const { default: hre } = await import(hhEntry);
  const connection = await hre.network.connect();
  rpc = connection.provider;
  const transport = custom(rpc);
  client = createPublicClient({ chain: hardhat, transport }) as PublicClient;
  const wallet = (k: Hex) => createWalletClient({ chain: hardhat, transport, account: privateKeyToAccount(k) });
  owner = wallet(keys.owner);
  agent = wallet(keys.agent);
  other = wallet(keys.other);
  for (const w of [owner, agent, other])
    await rpc.request({ method: "hardhat_setBalance", params: [w.account.address, "0x56BC75E2D63100000"] });

  const mocks = "test/mocks/Mocks.sol";
  verifier = await deploy(owner, artifact(`${mocks}/MockPqVerifier.json`));
  const factory = await deploy(
    owner,
    artifact("contracts/AgentBudgetVaultFactory.sol/AgentBudgetVaultFactory.json"),
    [verifier, 0n, []],
  );
  const token = artifact(`${mocks}/MockToken.json`);
  usdc = await deploy(owner, token, ["USD Coin", "USDC"]);
  router = await deploy(owner, artifact(`${mocks}/MockRouter.json`));

  await send(owner, factory, factoryAbi, "createVault", [keccak256(PK), owner.account.address, "0x0000000000000000000000000000000000000000"]);
  vault = (await client.readContract({
    address: factory,
    abi: factoryAbi,
    functionName: "vaultOf",
    args: [owner.account.address],
  })) as Address;
  await send(owner, usdc, token.abi, "mint", [vault, USDC(10_000)]);

  const block = await client.getBlock();
  const setup = [
    encodeAction("setAgent", [agent.account.address, block.timestamp + 30n * 86400n]),
    encodeAction("setTokenLimit", [agent.account.address, usdc, USDC(100), USDC(300)]),
    encodeAction("setRecipientAllowed", [alice, true]),
    encodeAction("setCallAllowed", [router, "0x" + keccak256(stringToHex("bridge(address,uint256,address)")).slice(2, 10) as Hex, true]),
  ];
  const queued = [];
  for (const action of setup) {
    const r = await asOwner(action);
    assert.ok(r.queued, "loosening changes are queued");
    queued.push(r.queued);
  }
  await assert.rejects(executeQueued(client, other, vault, queued[0]), "can't run before 48 hours");
  await wait(48 * 3600);
  for (const q of queued) await executeQueued(client, other, vault, q);
});

after(() => {
  process.chdir(path.dirname(fileURLToPath(import.meta.url)));
});

describe("agent tools", () => {
  it("reads the budget", async () => {
    const b = await readBudget(client, vault, agent.account.address, usdc);
    assert.equal(b.active, true);
    assert.equal(b.paused, false);
    assert.equal(b.perPayment, USDC(100));
    assert.equal(b.available, USDC(300));
    assert.equal(b.symbol, "USDC");
  });

  it("pays an approved wallet", async () => {
    await pay(client, agent, { vault, token: usdc, to: alice, amount: USDC(40) });
    const bal = await client.readContract({ address: usdc, abi: erc20Abi, functionName: "balanceOf", args: [alice] });
    assert.equal(bal, USDC(40));
  });

  it("refuses with a plain reason before sending", async () => {
    await assert.rejects(pay(client, agent, { vault, token: usdc, to: alice, amount: USDC(101) }), (e) => {
      assert.ok(e instanceof VaultRuleError);
      assert.equal(e.rule, "perPayment");
      return true;
    });
    await assert.rejects(pay(client, agent, { vault, token: usdc, to: mallory, amount: USDC(1) }), { rule: "recipient" });
    await assert.rejects(pay(client, other, { vault, token: usdc, to: alice, amount: USDC(1) }), { rule: "agent" });
  });

  it("sends a bridge build through the vault as one call", async () => {
    const bridgeAbi = [
      {
        type: "function",
        name: "bridge",
        stateMutability: "nonpayable",
        inputs: [
          { name: "token", type: "address" },
          { name: "amount", type: "uint256" },
          { name: "to", type: "address" },
        ],
        outputs: [],
      },
    ] as const;
    const amount = USDC(25);
    const steps = [
      { to: usdc, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [router, amount] }), value: "0" },
      { to: router, data: encodeFunctionData({ abi: bridgeAbi, functionName: "bridge", args: [usdc, amount, alice] }), value: "0" },
    ];
    const call = fromBuild(steps);
    assert.equal(call.amount, amount);
    const before = await readBudget(client, vault, agent.account.address, usdc);
    await callContract(client, agent, { vault, ...call, ref: privatePayoutRef("order-1", keccak256("0x01")) });
    const afterB = await readBudget(client, vault, agent.account.address, usdc);
    assert.ok(before.available - afterB.available >= amount - USDC(0.1), "budget used (it refills a little each second)");
    const allowance = await client.readContract({ address: usdc, abi: erc20Abi, functionName: "allowance", args: [vault, router] });
    assert.equal(allowance, 0n);
  });

  it("rejects builds the vault can't run", () => {
    const approve = encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [mallory, 1n] });
    assert.throws(() => fromBuild([{ to: usdc, data: approve }, { to: router, data: "0x12345678" }]), { rule: "build" });
    assert.throws(() => fromBuild([{ to: router, data: "0x12345678", value: "1" }]), { rule: "build" });
  });
});

describe("owner tools", () => {
  it("computes the same digest as the vault", async () => {
    const action = encodeAction("withdraw", [usdc, 1n]);
    const nonce = await client.readContract({ address: vault, abi: vaultAbi, functionName: "nonce" });
    const onChain = await client.readContract({ address: vault, abi: vaultAbi, functionName: "actionDigest", args: [action, nonce] });
    assert.equal(actionDigest(31337, vault, nonce, action), onChain);
  });

  it("signs with a real ML-DSA-44 key that only verifies for that vault, nonce and action", () => {
    const key = newPqKey(new Uint8Array(32).fill(7));
    const action = encodeAction("withdraw", [usdc, 1n]);
    const digest = actionDigest(31337, vault, 5n, action);
    const sig = mlDsaSigner(key.secretKey)(digest);
    assert.equal(verifyOwnerSignature(key.publicKey, digest, sig), true);
    assert.equal(verifyOwnerSignature(key.publicKey, actionDigest(31337, vault, 6n, action), sig), false);
    assert.equal(verifyOwnerSignature(key.publicKey, actionDigest(42161, vault, 5n, action), sig), false);
    assert.equal(verifyOwnerSignature(key.publicKey, actionDigest(31337, mallory, 5n, action), sig), false);
    assert.equal(key.keyHash, keccak256(key.publicKey));
  });

  it("tightening runs at once", async () => {
    const r = await asOwner(encodeAction("setTokenLimit", [agent.account.address, usdc, USDC(90), USDC(300)]));
    assert.equal(r.queued, undefined);
    const b = await readBudget(client, vault, agent.account.address, usdc);
    assert.equal(b.perPayment, USDC(90));
  });
});

describe("MCP server", () => {
  let mcp: Client;

  before(async () => {
    const server = createServer({ client, agent, vault });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    mcp = new Client({ name: "test", version: "0" });
    await mcp.connect(b);
  });

  const textOf = (r: Awaited<ReturnType<Client["callTool"]>>) => (r.content as { text: string }[])[0].text;

  it("lists the agent tools and nothing that changes the owner's settings", async () => {
    const { tools } = await mcp.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), [
      "vault_budget",
      "vault_call",
      "vault_call_from_build",
      "vault_pay",
      "vault_private_payout_ref",
      "vault_shared_request",
    ]);
  });

  it("checks the budget", async () => {
    const r = await mcp.callTool({ name: "vault_budget", arguments: { token: usdc } });
    assert.ok(!r.isError, textOf(r));
    const body = JSON.parse(textOf(r));
    assert.equal(body.perPayment, "90 USDC");
    assert.equal(body.paused, false);
  });

  it("pays in whole token units", async () => {
    const r = await mcp.callTool({ name: "vault_pay", arguments: { token: usdc, to: alice, amount: "12.5" } });
    assert.ok(!r.isError, textOf(r));
    assert.match(textOf(r), /Paid 12.5/);
  });

  it("explains a refusal instead of sending", async () => {
    const r = await mcp.callTool({ name: "vault_pay", arguments: { token: usdc, to: alice, amount: "95" } });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /Not allowed by the vault: That is over the cap/);
    const r2 = await mcp.callTool({ name: "vault_pay", arguments: { token: usdc, to: mallory, amount: "1" } });
    assert.match(textOf(r2), /not on the owner's list/);
  });

  it("stops when the owner pauses", async () => {
    await send(owner, vault, vaultAbi as Abi, "pause", []);
    const r = await mcp.callTool({ name: "vault_pay", arguments: { token: usdc, to: alice, amount: "1" } });
    assert.match(textOf(r), /paused/);
  });
});

describe("deploy check", () => {
  it("deploys a factory, makes a vault, runs a signed owner action and refuses a broken signature", async () => {
    const r = await deployFactoryAndCheck(client, other, {
      verifier,
      factoryArtifact: artifact("contracts/AgentBudgetVaultFactory.sol/AgentBudgetVaultFactory.json"),
      pq: { publicKey: PK, keyHash: keccak256(PK), sign: mockSign },
    });
    assert.equal(r.brokenSignatureRejected, true);
    assert.equal(r.firstBudgetAtOnce, true);
    assert.ok(r.ownerActionGas > 0n);
    const n = await client.readContract({ address: r.demoVault, abi: vaultAbi, functionName: "nonce" });
    assert.equal(n, 1n, "one owner action used the nonce");
  });
});

describe("launch cap settings for a deploy", () => {
  const usdc = "0x00000000000000000000000000000000000000a1";
  const usdg = "0x00000000000000000000000000000000000000A2";
  it("reads whole dollars and a list of stablecoins", () => {
    const r = parseLaunchRules(" 500 ", `${usdc}, ${usdg}`);
    assert.ok(typeof r !== "string");
    assert.equal(r.cap, 500n * 10n ** 18n);
    assert.equal(r.tokens.length, 2);
  });
  it("treats blank as no cap", () => {
    assert.deepEqual(parseLaunchRules("", ""), { cap: 0n, tokens: [] });
    assert.deepEqual(parseLaunchRules(undefined, undefined), { cap: 0n, tokens: [] });
  });
  it("refuses settings the factory would refuse", () => {
    assert.match(parseLaunchRules("500", "") as string, /at least one stablecoin/);
    assert.match(parseLaunchRules("0", usdc) as string, /must be empty/);
    assert.match(parseLaunchRules("5e2", usdc) as string, /whole number/);
    assert.match(parseLaunchRules("-1", usdc) as string, /whole number/);
    assert.match(parseLaunchRules("500", "0x12") as string, /isn't an address/);
    assert.match(parseLaunchRules("500", `${usdc},${usdc.toUpperCase().replace("0X", "0x")}`) as string, /twice/);
  });
});

describe("mainnet deploy guards", () => {
  it("keeps real networks away from scripts unless the deploy confirms", () => {
    assert.match(pickNetwork("arbitrum-one", false) as string, /real network/);
    assert.match(pickNetwork("robinhood", false) as string, /real network/);
    assert.equal((pickNetwork("arbitrum-one", true) as { chain: { id: number } }).chain.id, 42161);
    assert.equal((pickNetwork("robinhood", true) as { chain: { id: number } }).chain.id, 4663);
    assert.match(pickNetwork("bsc", false) as string, /real network/);
    assert.equal((pickNetwork("bsc", true) as { chain: { id: number } }).chain.id, 56);
    assert.equal((pickNetwork("arbitrum-sepolia", false) as { mainnet?: boolean }).mainnet, undefined);
    assert.ok(mainnetConfirmed(" Deploy to Mainnet "));
    assert.ok(!mainnetConfirmed("yes"));
    assert.ok(!mainnetConfirmed(undefined));
  });
  it("needs a cap on mainnet, no bigger than $100,000, in listed stablecoins only", () => {
    const arb = pickNetwork("arbitrum-one", true) as Exclude<ReturnType<typeof pickNetwork>, string>;
    const usdc = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831";
    const usdt = "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9";
    const usdg = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
    const d = 10n ** 18n;
    assert.equal(mainnetLaunchProblem(arb, 500n * d, [usdc, usdt]), undefined);
    assert.match(mainnetLaunchProblem(arb, 0n, []) ?? "", /needs a launch cap/);
    assert.match(mainnetLaunchProblem(arb, 100_001n * d, [usdc]) ?? "", /at most/);
    // Robinhood Chain's USDG address is not Arbitrum One's.
    assert.match(mainnetLaunchProblem(arb, 500n * d, [usdg]) ?? "", /isn't one of the stablecoins/);
    const arbUsdg = "0x004B506865409877C9fA29bfb1eBA929984B9bbC";
    assert.equal(mainnetLaunchProblem(arb, 500n * d, [usdc, usdt, arbUsdg]), undefined);
    const rh = pickNetwork("robinhood", true) as Exclude<ReturnType<typeof pickNetwork>, string>;
    assert.equal(mainnetLaunchProblem(rh, 500n * d, [usdg]), undefined);
    assert.match(mainnetLaunchProblem(rh, 500n * d, [usdc]) ?? "", /isn't one of the stablecoins/);
    const bnb = pickNetwork("bsc", true) as Exclude<ReturnType<typeof pickNetwork>, string>;
    assert.equal(mainnetLaunchProblem(bnb, 500n * d, ["0x55d398326f99059fF775485246999027B3197955"]), undefined);
    assert.match(mainnetLaunchProblem(bnb, 500n * d, [usdc]) ?? "", /isn't one of the stablecoins/);
  });
});
