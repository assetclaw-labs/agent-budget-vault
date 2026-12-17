// The Agent budget page in a real browser against a local chain. Starts `hardhat node`, deploys
// the verifier, factory and a test token, serves the built page, and drives it with a stand-in
// wallet that forwards to the node (whose test accounts are unlocked). Covers: connect, make the
// key, put it on chain, save the backup, create the vault, add money, give an agent a budget,
// wait 48 hours, run the changes, see the agent's payment, pause, unpause, withdraw, revoke,
// then on a "new phone" open the key from the backup and move the vault to a new wallet.
//
// Needs `npx hardhat build` in ../vault, `npm run build` here, and a Playwright Chromium.

import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type Browser, type BrowserContext, type Page, chromium } from "playwright";
import {
  type Abi,
  type Address,
  type Hex,
  createPublicClient,
  createWalletClient,
  erc20Abi,
  getAddress,
  hexToBytes,
  http,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hardhat } from "viem/chains";
import { factoryAbi, vaultAbi } from "../../agent/src/abi.ts";
import { deployEvmVerifier } from "../../agent/src/pqblob.ts";
import type { Agent } from "../../agent/src/vault.ts";

const webDir = fileURLToPath(new URL("../", import.meta.url));
const vaultDir = fileURLToPath(new URL("../../vault/", import.meta.url));
const RPC = "http://127.0.0.1:8545";
const PAGE_PORT = 4173;
const PW = "e2e test password 123";
const SHOTS = process.env.SHOTS_DIR;

// Hardhat's public test accounts.
const DEPLOYER = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const AGENT_KEY = "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6";
const OWNER = getAddress("0x70997970c51812dc3a010c7d01b50e0d17dc79c8");
const GUARDIAN = getAddress("0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc");
const AGENT = getAddress("0x90f79bf6eb2c4f870365e785982e1f101e93b906");
const PAYEE = getAddress("0x15d34aaf54267db7d7c367839aaf71a00a2c6a65");
const NEW_OWNER = getAddress("0x9965507d1a55bcc2695c58ba16fb37d819b0a4dc");
const THIRD_OWNER = getAddress("0x976ea74026e726554db657fa54763abd0c3a0aa9");

const children: ChildProcess[] = [];
function start(cmd: string, args: string[], cwd: string) {
  const c = spawn(cmd, args, { cwd, stdio: ["ignore", "pipe", "pipe"], detached: true });
  c.stdout?.on("data", () => {});
  c.stderr?.on("data", (d) => process.env.E2E_VERBOSE && process.stderr.write(d));
  children.push(c);
  return c;
}
function stopAll() {
  for (const c of children) {
    try {
      if (c.pid) process.kill(-c.pid, "SIGTERM");
    } catch {}
  }
}

async function waitFor(url: string, body?: string) {
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(url, body ? { method: "POST", headers: { "content-type": "application/json" }, body } : {});
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${url} didn't start`);
}

async function rpc(method: string, params: unknown[] = []) {
  const r = await fetch(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return (await r.json()) as { result?: unknown; error?: { code: number; message: string; data?: unknown } };
}

function artifact(rel: string) {
  const j = JSON.parse(fs.readFileSync(path.join(vaultDir, "artifacts", rel), "utf8"));
  return { abi: j.abi as Abi, bytecode: j.bytecode as Hex };
}

// ------------------------------------------------------------------ the stand-in wallet

async function walletContext(browser: Browser, account: Address): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext({ acceptDownloads: true, viewport: { width: 400, height: 860 } });
  await ctx.exposeFunction("__rpc", async (method: string, params: unknown[]) => {
    if (method === "eth_requestAccounts" || method === "eth_accounts") return { result: [account] };
    if (method === "wallet_switchEthereumChain" || method === "wallet_addEthereumChain") return { result: null };
    if (method === "eth_sendTransaction") {
      const tx = (params as { from?: string }[])[0];
      if (getAddress(tx.from ?? "0x0000000000000000000000000000000000000000") !== account)
        return { error: { code: 4100, message: "Not this wallet's account" } };
    }
    return rpc(method, params);
  });
  await ctx.addInitScript(() => {
    const w = window as unknown as {
      ethereum: unknown;
      __rpc: (m: string, p: unknown[]) => Promise<{ result?: unknown; error?: { code: number; message: string; data?: unknown } }>;
    };
    w.ethereum = {
      isStandIn: true,
      async request({ method, params }: { method: string; params?: unknown[] }) {
        const r = await w.__rpc(method, params ?? []);
        if (r.error) throw Object.assign(new Error(r.error.message), r.error);
        return r.result;
      },
      on() {},
      removeListener() {},
    };
  });
  const page = await ctx.newPage();
  page.on("dialog", (d) => d.accept());
  page.on("pageerror", (e) => console.error("page error:", e.message));
  return { ctx, page };
}

// ------------------------------------------------------------------ page helpers

/** Waits for the action to finish and checks the newest message says `text`. */
async function done(page: Page, text: string) {
  await page.waitForFunction(() => !document.querySelector(".busy"), undefined, { timeout: 120_000 });
  const first = (await page.locator(".notice").first().textContent()) ?? "(no message)";
  if (!first.includes(text)) throw new Error(`Expected "${text}", got: ${first.trim()}`);
  await page.locator(".notice button").first().click();
}

async function openDetails(page: Page, summary: string) {
  const pattern = summary.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&");
  await page.locator("summary").filter({ hasText: new RegExp(`^${pattern}$`) }).click();
}

async function shot(page: Page, name: string) {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });
}

async function refresh(page: Page) {
  await page.getByRole("button", { name: "Refresh" }).click();
  await page.waitForFunction(() => !document.querySelector(".busy"));
}

// ------------------------------------------------------------------ the run

async function main() {
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  start("npx", ["hardhat", "node", "--port", "8545"], vaultDir);
  await waitFor(RPC, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }));
  start("npx", ["vite", "preview", "--port", String(PAGE_PORT), "--strictPort", "--host", "127.0.0.1"], webDir);
  await waitFor(`http://127.0.0.1:${PAGE_PORT}/`);

  const transport = http(RPC);
  const client = createPublicClient({ chain: hardhat, transport });
  const deployer = createWalletClient({ chain: hardhat, transport, account: privateKeyToAccount(DEPLOYER) }) as Agent;
  const agent = createWalletClient({ chain: hardhat, transport, account: privateKeyToAccount(AGENT_KEY) }) as Agent;
  const { verifier } = await deployEvmVerifier(client as never, deployer, {
    helperCode: hexToBytes(`0x${fs.readFileSync(path.join(vaultDir, "pq-helpers/f1600_170.hex"), "utf8").trim()}`),
    inner: artifact("contracts/pq/MLDSA44Verifier.sol/MLDSA44Verifier.json"),
    adapter: artifact("contracts/MlDsaEvmVerifier.sol/MlDsaEvmVerifier.json"),
  });
  const deploy = async (a: { abi: Abi; bytecode: Hex }, args: unknown[]) => {
    const hash = await deployer.deployContract({ abi: a.abi, bytecode: a.bytecode, args } as never);
    return getAddress((await client.waitForTransactionReceipt({ hash })).contractAddress as Address);
  };
  const factory = await deploy(artifact("contracts/AgentBudgetVaultFactory.sol/AgentBudgetVaultFactory.json"), [verifier, 0n, []]);
  const usd = artifact("contracts/demo/TestUsd.sol/TestUsd.json");
  const token = await deploy(usd, []);
  await client.waitForTransactionReceipt({
    hash: await deployer.writeContract({ address: token, abi: usd.abi, functionName: "mint", args: [OWNER, 1_000_000_000n] } as never),
  });
  const balance = (a: Address) => client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [a] });
  const skip = async (s: number) => {
    await rpc("evm_increaseTime", [s]);
    await rpc("evm_mine");
  };

  const url = `http://127.0.0.1:${PAGE_PORT}/?local=${factory}&token=${token}`;
  const browser = await chromium.launch();
  const steps: string[] = [];
  const step = (s: string) => {
    steps.push(s);
    console.log(`ok ${steps.length} - ${s}`);
  };

  try {
    // ---------------------------------------------------------------- owner's phone
    const { page } = await walletContext(browser, OWNER);
    await page.goto(url);
    await page.getByRole("button", { name: "Connect wallet" }).click();
    await page.getByText("on Local test chain.").waitFor();
    step("connects the wallet on the local chain");

    await page.getByRole("button", { name: "Get 100 test tUSD" }).click();
    await done(page, "Your wallet now holds 1100 tUSD");
    assert.equal(await balance(OWNER), 1_100_000_000n);
    step("gets 100 test tUSD from the test token button");

    await page.locator('form[data-action="new-key"] input[name="password"]').fill(PW);
    await page.locator('form[data-action="new-key"] input[name="password2"]').fill(PW);
    await page.getByRole("button", { name: "Make key" }).click();
    await done(page, "Key made");
    const stored = await page.evaluate(() => localStorage.getItem("assetclaw-pq-key-backup") ?? "");
    assert.ok(stored.includes('"kind": "assetclaw-pq-key-backup"'));
    assert.ok(!/"seed"/.test(stored), "only the encrypted seed is stored");
    step("makes the post-quantum key and keeps only the encrypted backup");

    await page.getByRole("button", { name: "Put key on Local test chain" }).click();
    await done(page, "Your key is on Local test chain");
    assert.equal(await page.getByRole("button", { name: "Create vault" }).isDisabled(), true, "no vault before the backup is saved");
    step("puts the key on chain, and won't create a vault before the backup is saved");

    let [dl] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download backup file" }).click()]);
    await done(page, "Backup file saved");
    assert.match(dl.suggestedFilename(), /^assetclaw-key-backup-[0-9a-f]{8}\.json$/);

    await page.locator('form[data-action="create-vault"] input[name="guardian"]').fill(GUARDIAN);
    // Without an agent, the page asks you to say you know a later agent waits 48 hours.
    await page.getByRole("button", { name: "Create vault" }).click();
    await page.getByText("You haven't given an agent its first budget.").waitFor();
    await page.locator('form[data-action="create-vault"] input[name="noAgent"]').check();
    await page.getByRole("button", { name: "Create vault" }).click();
    await done(page, "Vault created");
    await page.getByText("You own this vault.").waitFor();
    const vault = getAddress(
      (await page.evaluate(() => JSON.parse(localStorage.getItem("assetclaw-pq-key-backup") ?? "{}").vaults?.["31337"])) as string,
    );
    assert.equal(await client.readContract({ address: vault, abi: vaultAbi, functionName: "owner" }), OWNER);
    assert.equal(await client.readContract({ address: vault, abi: vaultAbi, functionName: "guardian" }), GUARDIAN);
    [dl] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download backup file" }).click()]);
    await done(page, "Backup file saved");
    const backupText = fs.readFileSync((await dl.path()) as string, "utf8");
    assert.equal(getAddress(JSON.parse(backupText).vaults["31337"]), vault);
    await shot(page, "1-vault-created");
    step("creates the vault with a guardian; the backup now names the vault");

    await openDetails(page, "Add money");
    assert.equal(await page.locator('form[data-action="deposit"] input[name="token"]').inputValue(), token);
    await page.locator('form[data-action="deposit"] input[name="amount"]').fill("100");
    await page.getByRole("button", { name: "Send to vault" }).click();
    await done(page, "Sent 100 tUSD to the vault");
    await page.getByText("100 tUSD", { exact: false }).first().waitFor();
    assert.equal(await balance(vault), 100_000_000n);
    step("adds 100 tUSD to the vault");

    await openDetails(page, "Add an agent or change its budget");
    const f = page.locator('form[data-action="add-agent"]');
    await f.locator('input[name="agent"]').fill(AGENT);
    await f.locator('input[name="token"]').fill(token);
    await f.locator('input[name="perPayment"]').fill("5");
    await f.locator('input[name="perDay"]').fill("20");
    await f.locator('textarea[name="wallets"]').fill(PAYEE);
    await page.getByRole("button", { name: "Save budget" }).click();
    await done(page, "Saved 3 changes. 3 of them wait 48 hours");
    assert.equal(await page.locator("section", { hasText: "Changes waiting" }).locator("li").count(), 3);
    await page.getByText("Limit agent 0x90F7…b906 to 5 tUSD a payment and 20 tUSD a day").waitFor();
    await shot(page, "2-changes-waiting");
    step("queues the agent, its limits and its approved wallet for 48 hours");

    await skip(48 * 3600 + 60);
    await refresh(page);
    await page.getByRole("button", { name: "Run all 3 ready changes" }).click();
    await done(page, "Ran 3 changes");
    await page.getByText("Can spend").waitFor();
    await page.getByText("20 tUSD left today").waitFor();
    step("runs the three changes after 48 hours; the agent can spend");

    const { request } = await client.simulateContract({
      account: agent.account,
      address: vault,
      abi: vaultAbi,
      functionName: "pay",
      args: [token, PAYEE, 5_000_000n],
    });
    await client.waitForTransactionReceipt({ hash: await agent.writeContract(request) });
    await refresh(page);
    await page.getByText("5 tUSD to").waitFor();
    await page.getByText("15 tUSD left today").waitFor();
    await shot(page, "3-spending");
    step("shows the agent's 5 tUSD payment and 15 tUSD left today");

    await page.getByRole("button", { name: "Pause all agent spending" }).click();
    await done(page, "Paused.");
    await page.locator(".pill", { hasText: "Paused" }).waitFor();
    await assert.rejects(
      client.simulateContract({ account: agent.account, address: vault, abi: vaultAbi, functionName: "pay", args: [token, PAYEE, 1n] }),
    );
    step("pauses with one tap; the agent can't pay");

    await page.getByRole("button", { name: "Unpause" }).click();
    await done(page, "Unpaused");
    step("unpauses with the wallet and the post-quantum key");

    await openDetails(page, "Withdraw");
    await page.locator('form[data-action="withdraw"] input[name="amount"]').fill("10");
    await page.getByRole("button", { name: "Withdraw", exact: true }).click();
    await done(page, "Withdrew 10 tUSD");
    assert.equal(await balance(OWNER), 1_010_000_000n);
    step("withdraws 10 tUSD to the owner");

    await page.getByRole("button", { name: "Revoke now" }).click();
    await done(page, "can't spend any more");
    await page.locator(".pill", { hasText: "Off" }).waitFor();
    step("revokes the agent at once");

    // ---------------------------------------------------------------- new phone, new wallet
    const phone2 = await walletContext(browser, NEW_OWNER);
    const p2 = phone2.page;
    await p2.goto(url);
    await p2.getByRole("button", { name: "Connect wallet" }).click();
    await openDetails(p2, "Open a key from its backup file");
    await p2.locator('form[data-action="load-backup"] input[name="file"]').setInputFiles({
      name: "backup.json",
      mimeType: "application/json",
      buffer: Buffer.from(backupText),
    });
    await p2.locator('form[data-action="load-backup"] input[name="password"]').fill("not the password");
    await p2.locator('form[data-action="load-backup"] button[type="submit"]').click();
    await done(p2, "Wrong password");
    await openDetails(p2, "Open a key from its backup file");
    await p2.locator('form[data-action="load-backup"] input[name="file"]').setInputFiles({
      name: "backup.json",
      mimeType: "application/json",
      buffer: Buffer.from(backupText),
    });
    await p2.locator('form[data-action="load-backup"] input[name="password"]').fill(PW);
    await p2.locator('form[data-action="load-backup"] button[type="submit"]').click();
    await done(p2, "Key opened from the backup");
    step("opens the key from the backup file on a new phone, and refuses a wrong password");

    await openDetails(p2, "Lost the wallet that owned your vault?");
    assert.equal(getAddress(await p2.locator('form[data-action="start-wallet-recovery"] input[name="vault"]').inputValue()), vault);
    await p2.getByRole("button", { name: "Move vault to this wallet" }).click();
    await done(p2, "Wallet recovery started");
    await p2.getByText("A wallet recovery is waiting").waitFor();
    await refresh(page);
    await page.getByText("A wallet recovery is waiting").waitFor();
    await shot(page, "4-recovery-warning");
    step("starts moving the vault to the new wallet with the key alone; the old phone sees the warning");

    await skip(14 * 86400 + 60);
    await refresh(p2);
    await p2.getByRole("button", { name: "Finish recovery" }).click();
    await done(p2, "Recovery finished");
    await p2.getByText("You own this vault.").waitFor();
    assert.equal(await client.readContract({ address: vault, abi: vaultAbi, functionName: "owner" }), NEW_OWNER);
    await shot(p2, "5-new-owner");
    step("finishes after 14 days; the new wallet owns the vault");

    // ---------------------------------------------------------------- a vault with its first budget
    const phone3 = await walletContext(browser, THIRD_OWNER);
    const p3 = phone3.page;
    await p3.goto(url);
    await p3.getByRole("button", { name: "Connect wallet" }).click();
    await p3.getByText("on Local test chain.").waitFor();
    await p3.locator('form[data-action="new-key"] input[name="password"]').fill(PW);
    await p3.locator('form[data-action="new-key"] input[name="password2"]').fill(PW);
    await p3.getByRole("button", { name: "Make key" }).click();
    await done(p3, "Key made");
    await p3.getByRole("button", { name: "Put key on Local test chain" }).click();
    await done(p3, "Your key is on Local test chain");
    await Promise.all([p3.waitForEvent("download"), p3.getByRole("button", { name: "Download backup file" }).click()]);
    await done(p3, "Backup file saved");
    // The first-budget section is open from the start.
    const c = p3.locator('form[data-action="create-vault"]');
    assert.equal(await c.locator('input[name="token"]').inputValue(), token, "test tUSD is filled in");
    await c.locator('input[name="agent"]').fill(AGENT);
    await c.locator('input[name="perPayment"]').fill("4");
    await c.locator('input[name="perDay"]').fill("12");
    await c.locator('textarea[name="wallets"]').fill(PAYEE);
    await p3.getByRole("button", { name: "Create vault" }).click();
    await done(p3, "the agent's budget works now");
    await p3.getByText("Can spend").waitFor();
    await p3.getByText("12 tUSD left today").waitFor();
    const waiting = p3.locator("section", { hasText: "Changes waiting" });
    await waiting.getByText("Nothing is waiting.").waitFor();
    assert.equal(await waiting.locator("li").count(), 0, "nothing waits");
    const vault3 = getAddress(
      await client.readContract({ address: factory, abi: factoryAbi, functionName: "vaultOf", args: [THIRD_OWNER] }),
    );
    step("creates a vault with the agent's first budget; it can spend at once");

    await client.waitForTransactionReceipt({
      hash: await deployer.writeContract({ address: token, abi: usd.abi, functionName: "mint", args: [vault3, 50_000_000n] } as never),
    });
    const paid = await client.simulateContract({
      account: agent.account,
      address: vault3,
      abi: vaultAbi,
      functionName: "pay",
      args: [token, PAYEE, 4_000_000n],
    });
    await client.waitForTransactionReceipt({ hash: await agent.writeContract(paid.request) });
    await refresh(p3);
    await p3.getByText("8 tUSD left today").waitFor();
    await shot(p3, "6-first-budget");
    step("the agent pays from the new vault in the same hour it was created");

    console.log(`\n${steps.length} steps passed`);
  } finally {
    await browser.close();
  }
}

main()
  .then(() => {
    stopAll();
    process.exit(0);
  })
  .catch((e) => {
    console.error(e);
    stopAll();
    process.exit(1);
  });
