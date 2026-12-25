// The page's whole owner flow, without the browser: the same functions the page calls, on
// Hardhat's in-process chain with the real ML-DSA-44 verifier. Make the key, put it on chain,
// create the vault, give an agent a budget, wait 48 hours, watch it spend, and move the vault
// to a new wallet with the key alone. Run `npx hardhat build` in ../vault first.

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
  zeroAddress,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hardhat } from "viem/chains";
import { factoryAbi, vaultAbi } from "../../agent/src/abi.ts";
import { encodeAction, executeQueued, ownerAction } from "../../agent/src/owner.ts";
import { deployEvmVerifier } from "../../agent/src/pqblob.ts";
import { type Agent, VaultRuleError, pay } from "../../agent/src/vault.ts";
import { decryptSeed, encryptSeed, withAddresses } from "../src/lib/backup.ts";
import {
  type SessionKey,
  checkBlob,
  deployBlob,
  newSeed,
  openKey,
  sign,
  signCancelRecovery,
  signWalletRecovery,
  vaultKeyOn,
} from "../src/lib/key.ts";
import {
  factoryLaunch,
  factoryVersion,
  findVaultOrigin,
  getLogsSafe,
  loadVault,
  olderVaultOf,
  vaultCreatedBlock,
  vaultOf,
} from "../src/lib/vault.ts";

const vaultDir = fileURLToPath(new URL("../../vault/", import.meta.url));
const testDir = path.dirname(fileURLToPath(import.meta.url));
// Hardhat's public test keys.
const KEYS = {
  deployer: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  owner: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  guardian: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  agent: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
  newOwner: "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba",
} as const;
const PAYEE = getAddress("0x15d34aaf54267db7d7c367839aaf71a00a2c6a65");
const PW = "a long test password";

function artifact(rel: string) {
  const j = JSON.parse(fs.readFileSync(path.join(vaultDir, "artifacts", rel), "utf8"));
  return { abi: j.abi as Abi, bytecode: j.bytecode as Hex };
}

let rpc: { request(a: { method: string; params?: unknown[] }): Promise<unknown> };
let client: PublicClient;
let w: Record<keyof typeof KEYS, Agent>;
let net: { factory: Address; fromBlock: bigint };
let token: Address;
let key: SessionKey;
let vault: Address;
let created: bigint;

async function skip(seconds: number) {
  await rpc.request({ method: "evm_increaseTime", params: [seconds] });
  await rpc.request({ method: "evm_mine", params: [] });
}

async function send(from: Agent, address: Address, functionName: string, args: unknown[] = [], abi: Abi = vaultAbi) {
  const { request } = await client.simulateContract({
    account: from.account,
    address,
    abi,
    functionName,
    args,
  } as never);
  const hash = await from.writeContract(request as never);
  const r = await client.waitForTransactionReceipt({ hash });
  assert.equal(r.status, "success");
}

async function act(name: Parameters<typeof encodeAction>[0], args: readonly unknown[]) {
  const vk = vaultKeyOn(key, hardhat.id)!;
  return ownerAction(client, w.owner, {
    vault,
    action: encodeAction(name, args as never),
    publicKey: vk.vaultKey,
    sign: (d) => sign(key, d),
  });
}

before(async () => {
  process.chdir(vaultDir);
  const hhEntry = pathToFileURL(path.join(vaultDir, "node_modules/hardhat/dist/src/index.js")).href;
  const { default: hre } = await import(hhEntry);
  const connection = await hre.network.connect();
  rpc = connection.provider;
  const transport = custom(connection.provider);
  client = createPublicClient({ chain: hardhat, transport }) as PublicClient;
  w = Object.fromEntries(
    Object.entries(KEYS).map(([k, pk]) => [
      k,
      createWalletClient({ chain: hardhat, transport, account: privateKeyToAccount(pk) }) as Agent,
    ]),
  ) as typeof w;
  for (const x of Object.values(w))
    await rpc.request({ method: "hardhat_setBalance", params: [x.account.address, "0x56BC75E2D63100000"] });

  const { verifier } = await deployEvmVerifier(client, w.deployer, {
    helperCode: hexToBytes(`0x${fs.readFileSync(path.join(vaultDir, "pq-helpers/f1600_170.hex"), "utf8").trim()}`),
    inner: artifact("contracts/pq/MLDSA44Verifier.sol/MLDSA44Verifier.json"),
    adapter: artifact("contracts/MlDsaEvmVerifier.sol/MlDsaEvmVerifier.json"),
  });
  const deploy = async (a: { abi: Abi; bytecode: Hex }, args: unknown[]) => {
    const hash = await w.deployer.deployContract({ abi: a.abi, bytecode: a.bytecode, args } as never);
    return getAddress((await client.waitForTransactionReceipt({ hash })).contractAddress as Address);
  };
  const factory = await deploy(artifact("contracts/AgentBudgetVaultFactory.sol/AgentBudgetVaultFactory.json"), [
    verifier,
    0n,
    [],
  ]);
  token = await deploy(artifact("contracts/demo/TestUsd.sol/TestUsd.json"), []);
  net = { factory, fromBlock: 0n };
});

after(() => process.chdir(testDir));

describe("the page's owner flow", () => {
  it("makes a key, puts it on chain and keeps the blob's address in the backup", async () => {
    const seed = newSeed();
    key = openKey(seed, await encryptSeed(seed, PW));
    assert.equal(await checkBlob(client, key, hardhat.id), false);
    const blob = await deployBlob(client, w.owner, key);
    key.backup = withAddresses(key.backup, hardhat.id, { blob });
    assert.equal(await checkBlob(client, key, hardhat.id), true);

    // A backup naming some other contract as the blob is caught before use.
    const wrong = openKey(seed, withAddresses(key.backup, hardhat.id, { blob: token }));
    assert.equal(await checkBlob(client, wrong, hardhat.id), false);
  });

  it("creates the vault with the key's hash, and finds it again from the factory", async () => {
    const vk = vaultKeyOn(key, hardhat.id)!;
    const { request } = await client.simulateContract({
      account: w.owner.account,
      address: net.factory,
      abi: factoryAbi,
      functionName: "createVault",
      args: [vk.keyHash, w.owner.account.address, w.guardian.account.address],
    });
    await client.waitForTransactionReceipt({ hash: await w.owner.writeContract(request) });
    vault = (await vaultOf(client, net as never, w.owner.account.address))!;
    assert.ok(vault);
    created = (await vaultCreatedBlock(client, net as never, vault))!;
    assert.ok(created > 0n);
    assert.equal(await vaultCreatedBlock(client, net as never, PAYEE), undefined, "not a vault of this factory");

    const v = await loadVault(client, vault, created);
    assert.equal(v.owner, w.owner.account.address);
    assert.equal(v.guardian, w.guardian.account.address);
    assert.equal(v.pqKeyHash, vk.keyHash);
    assert.equal(v.paused, false);
    assert.equal(v.recovery.kind, "none");
    assert.deepEqual(v.agents, []);
  });

  it("queues a new agent's budget for 48 hours, then runs it", async () => {
    await send(w.deployer, token, "mint", [vault, 100_000_000n], artifact("contracts/demo/TestUsd.sol/TestUsd.json").abi);
    const expiry = BigInt(Number((await client.getBlock()).timestamp) + 30 * 86400);
    for (const [name, args] of [
      ["setAgent", [w.agent.account.address, expiry]],
      ["setTokenLimit", [w.agent.account.address, token, 5_000_000n, 20_000_000n]],
      ["setRecipientAllowed", [PAYEE, true]],
    ] as const) {
      const r = await act(name, args);
      assert.ok(r.queued, `${name} must wait`);
    }

    let v = await loadVault(client, vault, created, [token]);
    assert.deepEqual(
      v.queued.map((q) => q.what),
      [
        `Add agent ${w.agent.account.address.slice(0, 6)}…${w.agent.account.address.slice(-4)} until ${new Date(Number(expiry) * 1000).toISOString().slice(0, 10)}`,
        `Limit agent ${w.agent.account.address.slice(0, 6)}…${w.agent.account.address.slice(-4)} to 5 tUSD a payment and 20 tUSD a day`,
        "Approve wallet 0x15d3…6A65",
      ],
    );
    assert.equal(v.tokens[token].balance, 100_000_000n);
    assert.ok(v.queued.every((q) => q.eta > v.now));

    await skip(48 * 3600);
    v = await loadVault(client, vault, created);
    for (const q of v.queued) await executeQueued(client, w.guardian, vault, q);
    v = await loadVault(client, vault, created);
    assert.deepEqual(v.queued, []);
    assert.equal(v.agents.length, 1);
    assert.equal(v.agents[0].active, true);
    assert.deepEqual(
      v.agents[0].limits.map((l) => [l.token, l.perPayment, l.perDay, l.available]),
      [[token, 5_000_000n, 20_000_000n, 20_000_000n]],
    );
    assert.deepEqual(v.recipients, [PAYEE]);
  });

  it("shows what the agent spent, and what is left today", async () => {
    await pay(client, w.agent, { vault, token, to: PAYEE, amount: 5_000_000n });
    const v = await loadVault(client, vault, created);
    assert.equal(v.payments.length, 1);
    assert.deepEqual(
      [v.payments[0].agent, v.payments[0].to, v.payments[0].amount, v.payments[0].kind],
      [w.agent.account.address, PAYEE, 5_000_000n, "direct"],
    );
    assert.ok(v.payments[0].time > 0);
    assert.equal(v.agents[0].limits[0].available, 15_000_000n);
    assert.equal(v.tokens[token].balance, 95_000_000n);
  });

  it("pauses with the guardian's wallet alone, and unpauses at once with the key", async () => {
    await send(w.guardian, vault, "pause");
    assert.equal((await loadVault(client, vault, created)).paused, true);
    await assert.rejects(pay(client, w.agent, { vault, token, to: PAYEE, amount: 1n }));
    const r = await act("unpause", []);
    assert.equal(r.queued, undefined, "unpausing takes effect at once");
    assert.equal((await loadVault(client, vault, created)).paused, false);
  });

  it("removes an approved wallet at once", async () => {
    const r = await act("setRecipientAllowed", [PAYEE, false]);
    assert.equal(r.queued, undefined);
    assert.deepEqual((await loadVault(client, vault, created)).recipients, []);
  });

  it("moves the vault to a new wallet with the key from the backup file, after 14 days", async () => {
    const vk = vaultKeyOn(key, hardhat.id)!;
    // The new phone opens the key from the backup file.
    const text = JSON.stringify(withAddresses(key.backup, hardhat.id, { vault }));
    const { seed, backup } = await decryptSeed(text, PW);
    const restored = openKey(seed, backup);
    assert.equal(backup.vaults[String(hardhat.id)], vault);
    assert.equal(vaultKeyOn(restored, hardhat.id)!.keyHash, vk.keyHash);

    const newOwner = w.newOwner.account.address;
    let sig = await signWalletRecovery(client, restored, vault, newOwner);
    await send(w.newOwner, vault, "startWalletRecovery", [newOwner, vk.vaultKey, sig]);
    let v = await loadVault(client, vault, created);
    assert.equal(v.recovery.kind, "wallet");
    assert.equal(getAddress(`0x${v.recovery.value.slice(26)}`), newOwner);

    // The key can also cancel it (for when the old wallet was stolen, not lost).
    sig = await signCancelRecovery(client, restored, vault);
    await send(w.newOwner, vault, "cancelRecoveryWithPq", [vk.vaultKey, sig]);
    assert.equal((await loadVault(client, vault, created)).recovery.kind, "none");

    sig = await signWalletRecovery(client, restored, vault, newOwner);
    await send(w.newOwner, vault, "startWalletRecovery", [newOwner, vk.vaultKey, sig]);
    await skip(14 * 86400);
    await send(w.newOwner, vault, "finishRecovery");
    v = await loadVault(client, vault, created);
    assert.equal(v.owner, newOwner);
    assert.equal(v.recovery.kind, "none");
  });

  it("creates a vault with its first budget in place, so the agent can spend at once", async () => {
    assert.equal(await factoryVersion(client, net.factory), 6n);
    assert.equal(await factoryVersion(client, token), 1n, "a contract with no VERSION counts as an old factory");

    const vk = vaultKeyOn(key, hardhat.id)!;
    const expiry = BigInt(Number((await client.getBlock()).timestamp) + 30 * 86400);
    const setup = [
      encodeAction("setAgent", [w.agent.account.address, expiry]),
      encodeAction("setTokenLimit", [w.agent.account.address, token, 4_000_000n, 12_000_000n]),
      encodeAction("setRecipientAllowed", [PAYEE, true]),
      // A stand-in deposit call with the refund check on from the start (factory VERSION 4).
      encodeAction("setCallAllowed", [token, "0xe8017952", true]),
      encodeAction("setRefundArgument", [token, "0xe8017952", 1]),
    ];
    const { request } = await client.simulateContract({
      account: w.guardian.account,
      address: net.factory,
      abi: factoryAbi,
      functionName: "createVaultWithSetup",
      args: [vk.keyHash, w.guardian.account.address, w.owner.account.address, setup],
    });
    await client.waitForTransactionReceipt({ hash: await w.guardian.writeContract(request) });
    const second = (await vaultOf(client, net as never, w.guardian.account.address))!;
    const at = (await vaultCreatedBlock(client, net as never, second))!;
    assert.ok(at > created, "found at once, right after the create");

    let v = await loadVault(client, second, at, [token]);
    assert.deepEqual(v.queued, []);
    assert.equal(v.agents.length, 1);
    assert.equal(v.agents[0].active, true);
    assert.deepEqual(
      v.agents[0].limits.map((l) => [l.perPayment, l.perDay]),
      [[4_000_000n, 12_000_000n]],
    );
    assert.deepEqual(v.recipients, [PAYEE]);
    assert.deepEqual(v.calls, [{ target: getAddress(token), selector: "0xe8017952", refundArgument: 1 }]);

    await send(w.deployer, token, "mint", [second, 50_000_000n], artifact("contracts/demo/TestUsd.sol/TestUsd.json").abi);
    await pay(client, w.agent, { vault: second, token, to: PAYEE, amount: 4_000_000n });
    v = await loadVault(client, second, at, [token]);
    assert.equal(v.agents[0].limits[0].available, 8_000_000n);
  });

  it("after a new factory replaces the old one, still finds the owner's older vault", async () => {
    const verifier = await client.readContract({ address: net.factory, abi: factoryAbi, functionName: "verifier" });
    const f = artifact("contracts/AgentBudgetVaultFactory.sol/AgentBudgetVaultFactory.json");
    const fh = await w.deployer.deployContract({ abi: f.abi, bytecode: f.bytecode, args: [verifier, 0n, []] } as never);
    const newer = getAddress((await client.waitForTransactionReceipt({ hash: fh })).contractAddress as Address);
    const replaced = { factory: newer, fromBlock: 0n, olderFactories: [{ factory: net.factory, fromBlock: 0n }] } as never;

    assert.equal(await vaultOf(client, replaced, w.owner.account.address), undefined, "no vault from the new factory yet");
    assert.equal(await olderVaultOf(client, replaced, w.owner.account.address), vault);
    assert.deepEqual(await findVaultOrigin(client, replaced, vault), { block: created, older: true });
    assert.equal(await findVaultOrigin(client, replaced, PAYEE), undefined, "a wallet is no vault");

    const vk = vaultKeyOn(key, hardhat.id)!;
    await send(w.owner, newer, "createVault", [vk.keyHash, w.owner.account.address, zeroAddress], factoryAbi);
    const fresh = (await vaultOf(client, replaced, w.owner.account.address))!;
    assert.ok(fresh && fresh !== vault, "a new vault from the new factory");
    assert.equal((await findVaultOrigin(client, replaced, fresh))?.older, false);
  });

  it("with a launch cap, shows the cap and stops agents while the vault holds more", async () => {
    const verifier = await client.readContract({ address: net.factory, abi: factoryAbi, functionName: "verifier" });
    const f = artifact("contracts/AgentBudgetVaultFactory.sol/AgentBudgetVaultFactory.json");
    const fh = await w.deployer.deployContract({ abi: f.abi, bytecode: f.bytecode, args: [verifier, 100n * 10n ** 18n, [token]] } as never);
    const capped = getAddress((await client.waitForTransactionReceipt({ hash: fh })).contractAddress as Address);
    assert.deepEqual(await factoryLaunch(client, capped, 3n), { cap: 100n * 10n ** 18n, tokens: [token] });
    assert.deepEqual(await factoryLaunch(client, capped, 2n), { cap: 0n, tokens: [] }, "older factories have no cap");

    const vk = vaultKeyOn(key, hardhat.id)!;
    const expiry = BigInt(Number((await client.getBlock()).timestamp) + 30 * 86400);
    const setup = [
      encodeAction("setAgent", [w.agent.account.address, expiry]),
      encodeAction("setTokenLimit", [w.agent.account.address, token, 4_000_000n, 12_000_000n]),
      encodeAction("setRecipientAllowed", [PAYEE, true]),
    ];
    await send(w.owner, capped, "createVaultWithSetup", [vk.keyHash, w.owner.account.address, zeroAddress, setup], factoryAbi);
    const cv = (await vaultOf(client, { factory: capped, fromBlock: 0n } as never, w.owner.account.address))!;
    const at = (await vaultCreatedBlock(client, { factory: capped, fromBlock: 0n } as never, cv))!;

    const tusd = artifact("contracts/demo/TestUsd.sol/TestUsd.json").abi;
    await send(w.deployer, token, "mint", [cv, 100_000_000n], tusd);
    let v = await loadVault(client, cv, at, []);
    assert.deepEqual(v.launch, { cap: 100n * 10n ** 18n, tokens: [token], held: 100n * 10n ** 18n });
    assert.ok(v.tokens[token], "the launch stablecoin shows even when not asked for");
    await pay(client, w.agent, { vault: cv, token, to: PAYEE, amount: 4_000_000n });

    await send(w.deployer, token, "mint", [cv, 10_000_000n], tusd);
    v = await loadVault(client, cv, at, []);
    assert.equal(v.launch?.held, 106n * 10n ** 18n);
    await assert.rejects(
      pay(client, w.agent, { vault: cv, token, to: PAYEE, amount: 4_000_000n }),
      (e: unknown) => e instanceof VaultRuleError && e.rule === "launchCap",
    );
  });
});

describe("reading logs in pieces", () => {
  it("makes the pieces smaller when the RPC refuses a range", async () => {
    const ranges: [bigint, bigint][] = [];
    const out = await getLogsSafe(
      async (from, to) => {
        if (to - from + 1n > 2_000n) throw new Error("range too large");
        ranges.push([from, to]);
        return [Number(from)];
      },
      0n,
      9_999n,
      500_000n,
    );
    assert.ok(ranges.every(([a, b]) => b - a + 1n <= 2_000n));
    assert.equal(ranges[0][0], 0n);
    assert.equal(ranges.at(-1)![1], 9_999n);
    assert.equal(out.length, ranges.length);
  });
});
