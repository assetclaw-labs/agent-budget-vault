// The agent run (src/agentrun.ts) end to end on Hardhat's in-process chain, with the real
// ML-DSA-44 verifier: set up, wait out the 48 hours, spend, and be refused past the limits.
// Run `npx hardhat build` in ../vault first.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
  createPublicClient,
  createWalletClient,
  custom,
  getAddress,
  hexToBytes,
} from "viem";

const mintAbi = [
  { type: "function", name: "mint", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [] },
] as const;
import { privateKeyToAccount } from "viem/accounts";
import { hardhat } from "viem/chains";
import { factoryAbi, vaultAbi } from "../src/abi.ts";
import { LIMITS, type RunContext, TUSD, deriveWallets, runAgent } from "../src/agentrun.ts";
import { deployEvmVerifier } from "../src/pqblob.ts";
import { type Agent, VaultRuleError, pay } from "../src/vault.ts";
import { findStartBlock, readVolume } from "../src/volume.ts";

const vaultDir = fileURLToPath(new URL("../../vault/", import.meta.url));
// Hardhat's public test key #3; stands in for the deploy wallet's secret.
const DEPLOYER = "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6";

function artifact(rel: string) {
  const j = JSON.parse(fs.readFileSync(path.join(vaultDir, "artifacts", rel), "utf8"));
  return { abi: j.abi as Abi, bytecode: j.bytecode as Hex };
}

let ctx: RunContext;
let rpc: { request(a: { method: string; params?: unknown[] }): Promise<unknown> };

async function skip(seconds: number) {
  await rpc.request({ method: "evm_increaseTime", params: [seconds] });
  await rpc.request({ method: "evm_mine", params: [] });
}

before(async () => {
  process.chdir(vaultDir);
  const hhEntry = pathToFileURL(path.join(vaultDir, "node_modules/hardhat/dist/src/index.js")).href;
  const { default: hre } = await import(hhEntry);
  const connection = await hre.network.connect();
  rpc = connection.provider;
  const transport = custom(connection.provider);
  const client = createPublicClient({ chain: hardhat, transport }) as PublicClient;
  const deployer = createWalletClient({ chain: hardhat, transport, account: privateKeyToAccount(DEPLOYER) }) as Agent;
  await rpc.request({ method: "hardhat_setBalance", params: [deployer.account.address, "0x56BC75E2D63100000"] });

  const { verifier } = await deployEvmVerifier(client, deployer, {
    helperCode: hexToBytes(`0x${fs.readFileSync(path.join(vaultDir, "pq-helpers/f1600_170.hex"), "utf8").trim()}`),
    inner: artifact("contracts/pq/MLDSA44Verifier.sol/MLDSA44Verifier.json"),
    adapter: artifact("contracts/MlDsaEvmVerifier.sol/MlDsaEvmVerifier.json"),
  });
  const f = artifact("contracts/AgentBudgetVaultFactory.sol/AgentBudgetVaultFactory.json");
  const hash = await deployer.deployContract({ abi: f.abi, bytecode: f.bytecode, args: [verifier, 0n, []] } as never);
  const factory = getAddress((await client.waitForTransactionReceipt({ hash })).contractAddress as Address);

  ctx = {
    client,
    deployer,
    factory,
    tokenArtifact: artifact("contracts/demo/TestUsd.sol/TestUsd.json"),
    wallets: deriveWallets(hardhat, transport, DEPLOYER),
    // These first tests follow a vault from an older factory, where every budget waits 48 hours.
    firstBudgetAtCreation: false,
  };
});

after(() => {
  process.chdir(path.dirname(fileURLToPath(import.meta.url)));
});

describe("agent run", () => {
  it("makes the same wallets from the same key, and different ones for another label", () => {
    const t = custom(rpc);
    const a = deriveWallets(hardhat, t, DEPLOYER);
    const b = deriveWallets(hardhat, t, DEPLOYER);
    const c = deriveWallets(hardhat, t, DEPLOYER, "v2");
    assert.equal(a.owner.account.address, b.owner.account.address);
    assert.deepEqual(a.payees, b.payees);
    assert.notEqual(a.owner.account.address, c.owner.account.address);
    const all = new Set([a.owner, a.agent, a.stranger].map((w) => w.account.address).concat(a.payees, [a.unknownWallet]));
    assert.equal(all.size, 7);
  });

  it("step 1 sets up the vault and queues five post-quantum-signed changes for 48 hours", async () => {
    const r = await runAgent(ctx);
    assert.equal(r.step, "set-up");
    assert.equal(r.queuedTxs.length, 5);
    const now = Number((await ctx.client.getBlock()).timestamp);
    assert.ok(r.readyAt && r.readyAt >= now + 48 * 3600 - 60);
    const vault = await ctx.client.readContract({
      address: ctx.factory,
      abi: factoryAbi,
      functionName: "vaultOf",
      args: [ctx.wallets.owner.account.address],
    });
    assert.equal(getAddress(vault), r.vault);
    const [active] = await ctx.client.readContract({
      address: r.vault,
      abi: vaultAbi,
      functionName: "agents",
      args: [r.agent],
    });
    assert.equal(active, false, "the agent must not be active before the wait ends");
  });

  it("a run before the 48 hours are up waits and sends nothing", async () => {
    await skip(47 * 3600);
    const r = await runAgent(ctx);
    assert.equal(r.step, "waiting");
    assert.equal(r.executedTxs.length, 0);
    assert.equal(r.payments.length, 0);
  });

  it("after the wait, the agent pays approved wallets and the vault refuses everything past the limits", async () => {
    await skip(3600 + 60);
    const r = await runAgent(ctx);
    assert.equal(r.step, "spent");
    assert.equal(r.executedTxs.length, 5);
    assert.equal(r.availableBefore, LIMITS.perDay);
    assert.equal(r.payments.length, 2);
    assert.deepEqual(
      r.refusals.map((x) => x.vaultSaid),
      ["OverDailyCap", "RecipientNotAllowed", "OverPaymentCap", "NotAnAgent"],
    );
    for (const x of r.refusals) assert.doesNotMatch(x.toolSaid, /bug|failed/);
    assert.equal(r.vaultBalanceAfter, LIMITS.minted - 2n * LIMITS.payment);
  });

  it("a later run spends again once the daily budget has refilled", async () => {
    await skip(24 * 3600);
    const r = await runAgent(ctx);
    assert.equal(r.step, "spent");
    assert.equal(r.executedTxs.length, 0);
    assert.equal(r.payments.length, 2);
    assert.equal(r.refusals.length, 4);
  });
  it("the volume report counts each payment once, per token and day", async () => {
    // The run's vault is the only one this factory made.
    const firstVault = getAddress(
      await ctx.client.readContract({
        address: ctx.factory,
        abi: factoryAbi,
        functionName: "vaultOf",
        args: [ctx.wallets.owner.account.address],
      }),
    );
    const latest = await ctx.client.getBlockNumber();
    const start = await findStartBlock(ctx.client, ctx.factory, firstVault, latest, 7n);
    const v = await readVolume(ctx.client, ctx.factory, { fromBlock: start, chunk: 5n });
    assert.deepEqual(v.vaults, [firstVault]);
    // Two runs on two days, each with two payments of 40 tUSD.
    const byDay = v.days.filter((d) => d.symbol === "tUSD");
    assert.equal(byDay.length, 2);
    for (const d of byDay) {
      assert.equal(d.payments, 2);
      assert.equal(d.amount, "80");
      assert.equal(d.direct, "80");
      assert.equal(d.throughContract, "0");
      assert.equal(d.agents, 1);
    }
    assert.equal(new Set(v.rows.map((r) => `${r.txHash}:${r.logIndex}`)).size, v.rows.length);
    assert.ok(v.rows.every((r) => r.kind === "direct" && r.amount === LIMITS.payment));
  });

  it("with this factory, a fresh run creates the vault with its budget and spends at once", async () => {
    const t = custom(rpc);
    const r = await runAgent({ ...ctx, wallets: deriveWallets(hardhat, t, DEPLOYER, "at-creation"), firstBudgetAtCreation: undefined });
    assert.equal(r.step, "spent");
    assert.equal(r.budgetAtCreation, true);
    assert.equal(r.queuedTxs.length, 0);
    assert.equal(r.executedTxs.length, 0);
    assert.equal(r.availableBefore, LIMITS.perDay);
    assert.equal(r.payments.length, 2);
    assert.deepEqual(
      r.refusals.map((x) => x.vaultSaid),
      ["OverDailyCap", "RecipientNotAllowed", "OverPaymentCap", "NotAnAgent"],
    );
    const nonce = await ctx.client.readContract({ address: r.vault, abi: vaultAbi, functionName: "nonce" });
    assert.equal(nonce, 0n, "no owner signature was needed for the first budget");

    // A run the next day finds the same vault and spends again.
    await skip(24 * 3600);
    const again = await runAgent({ ...ctx, wallets: deriveWallets(hardhat, t, DEPLOYER, "at-creation"), firstBudgetAtCreation: undefined });
    assert.equal(again.step, "spent");
    assert.equal(again.vault, r.vault);
    assert.equal(again.payments.length, 2);
  });
});

describe("agent run with a launch cap", () => {
  // A factory with a $500 launch cap that counts the run's own tUSD. The cap's stablecoins must
  // exist when the factory is deployed, so the run's owner deploys tUSD first, as on the test networks.
  async function cappedFactory(label: string, capDollars: bigint, countTusd = true) {
    const w = deriveWallets(hardhat, custom(rpc), DEPLOYER, label);
    await rpc.request({ method: "hardhat_setBalance", params: [w.owner.account.address, "0x56BC75E2D63100000"] });
    const t = ctx.tokenArtifact;
    const th = await w.owner.deployContract({ abi: t.abi, bytecode: t.bytecode } as never);
    const tusd = getAddress((await ctx.client.waitForTransactionReceipt({ hash: th })).contractAddress as Address);
    let launchToken = tusd;
    if (!countTusd) {
      const oh = await ctx.deployer.deployContract({ abi: t.abi, bytecode: t.bytecode } as never);
      launchToken = getAddress((await ctx.client.waitForTransactionReceipt({ hash: oh })).contractAddress as Address);
    }
    const verifier = await ctx.client.readContract({ address: ctx.factory, abi: factoryAbi, functionName: "verifier" });
    const f = artifact("contracts/AgentBudgetVaultFactory.sol/AgentBudgetVaultFactory.json");
    const fh = await ctx.deployer.deployContract({
      abi: f.abi,
      bytecode: f.bytecode,
      args: [verifier, capDollars * 10n ** 18n, [launchToken]],
    } as never);
    const factory = getAddress((await ctx.client.waitForTransactionReceipt({ hash: fh })).contractAddress as Address);
    return { w, tusd, factory };
  }

  it("puts no more than the cap in the vault, then spends as usual", async () => {
    const { w, tusd, factory } = await cappedFactory("capped", 500n);
    const r = await runAgent({ ...ctx, factory, wallets: w, firstBudgetAtCreation: undefined });
    assert.equal(r.step, "spent");
    assert.equal(r.minted, 500n * TUSD);
    assert.equal(r.payments.length, 2);
    assert.equal(r.vaultBalanceAfter, 500n * TUSD - 2n * LIMITS.payment);

    // Someone sends more tUSD in: the vault is over its cap, and the agent tools refuse to spend.
    await rpc.request({ method: "evm_increaseTime", params: [24 * 3600] });
    const mh = await w.owner.writeContract({ address: tusd, abi: mintAbi, functionName: "mint", args: [r.vault, 1_000n * TUSD] } as never);
    await ctx.client.waitForTransactionReceipt({ hash: mh });
    await assert.rejects(
      pay(ctx.client, w.agent, { vault: r.vault as Address, token: tusd, to: w.payees[0], amount: LIMITS.payment }),
      (e: unknown) => e instanceof VaultRuleError && e.rule === "launchCap",
    );
  });

  it("a cap above 1,000 dollars still gets 1,000 tUSD", async () => {
    const { w, factory } = await cappedFactory("capped-big", 5_000n);
    const r = await runAgent({ ...ctx, factory, wallets: w, firstBudgetAtCreation: undefined });
    assert.equal(r.minted, LIMITS.minted);
  });

  it("stops before spending anything when the cap doesn't count the run's tUSD", async () => {
    const { w, factory } = await cappedFactory("capped-other", 500n, false);
    const before = await ctx.client.getTransactionCount({ address: w.owner.account.address });
    await assert.rejects(runAgent({ ...ctx, factory, wallets: w, firstBudgetAtCreation: undefined }), /launch cap allows only/);
    assert.equal(await ctx.client.getTransactionCount({ address: w.owner.account.address }), before);
  });
});
