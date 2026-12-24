// The shared daily budget's demo on test networks, for Reactive's Builder Rewards and the
// Arbitrum entry. Run by .github/workflows/shared-demo.yml after deploy-shared.ts.
//
// The test wallet owns one vault on Base Sepolia and one on Ethereum Sepolia (made on the first
// run), linked under one shared cap ($500 a day by default). Each vault alone would let the agent
// spend the whole cap, so only the ledger on Reactive can stop it going over.
//
// Each round, the agent asks both vaults at the same moment for 60% of what is left of today's
// shared budget. Either request fits alone; both together don't. The ledger must approve exactly
// one and refuse the other. The run records every transaction and how long each answer took.
// What is left shrinks each round, so one day's budget holds about ten rounds.
//
//   DEPLOYER_KEY     the test-only wallet from deploy-shared.ts; it owns the demo vaults
//   DEPLOYMENT_FILE  default ../deployments/shared-testnet.json
//   ROUNDS           default 10
//   SHARED_CAP       the demo vaults' shared cap in whole dollars, used when they are made (default 500)
//   OUT_FILE         where to write the results as JSON

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
  concat,
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  formatEther,
  formatUnits,
  getAddress,
  http,
  keccak256,
  parseEther,
  slice,
  stringToHex,
  zeroAddress,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sharedFactoryAbi, sharedLedgerAbi, sharedVaultAbi } from "../src/abi.ts";
import { type SharedAnswer, type SharedRequest, sharedPay, waitForSharedAnswer } from "../src/shared.ts";
import type { Agent } from "../src/vault.ts";
import { LEDGER_NETWORK, type SharedDeployment, VAULT_NETWORKS, type VaultNetwork } from "./shared-networks.ts";

const here = path.dirname(fileURLToPath(import.meta.url));

function fail(msg: string): never {
  console.error(`::error::${msg}`);
  process.exit(1);
}

const key = process.env.DEPLOYER_KEY?.trim();
if (!key || !/^(0x)?[0-9a-fA-F]{64}$/.test(key)) fail("DEPLOYER_KEY is missing or isn't a 32-byte hex key.");
const ownerKey = (key.startsWith("0x") ? key : `0x${key}`) as Hex;
const file = process.env.DEPLOYMENT_FILE?.trim() || path.join(here, "../../deployments/shared-testnet.json");
if (!fs.existsSync(file)) fail(`No deployment at ${file}. Run "Deploy the shared budget (test networks)" first and save its JSON there.`);
const dep: SharedDeployment = JSON.parse(fs.readFileSync(file, "utf8"));
const rounds = Number(process.env.ROUNDS?.trim() || "10");
if (!Number.isInteger(rounds) || rounds < 1 || rounds > 30) fail("ROUNDS must be a whole number from 1 to 30.");
const capText = process.env.SHARED_CAP?.trim() || "500";
if (!/^\d{1,6}$/.test(capText) || capText === "0") fail("SHARED_CAP must be a whole number of dollars, like 500.");
const capUsd = BigInt(capText) * 10n ** 18n;

// The agent's key and the paid wallet are derived from the test wallet's key, so every run uses
// the same ones. Neither ever holds anything of value.
const ownerAccount = privateKeyToAccount(ownerKey);
const agentAccount = privateKeyToAccount(keccak256(concat([ownerKey, stringToHex("shared budget demo agent")])));
const recipient = getAddress(slice(keccak256(concat([ownerKey, stringToHex("shared budget demo recipient")])), 12));
// The demo vaults never need an owner action, so their post-quantum key is a placeholder that no
// one can sign for. Pause still works with the wallet alone.
const PLACEHOLDER_PQ_HASH = keccak256(stringToHex("AssetClaw shared budget demo: no owner key"));

interface Side {
  net: VaultNetwork;
  client: PublicClient;
  owner: Agent;
  agent: Agent;
  vault: Address;
  token: Address;
}

async function connect(net: VaultNetwork): Promise<Omit<Side, "vault">> {
  const d = dep.chains[net.id];
  if (!d) fail(`The deployment has no ${net.name}.`);
  const transport = http(net.rpcUrl);
  const client = createPublicClient({ chain: net.chain, transport }) as PublicClient;
  if ((await client.getChainId()) !== net.chain.id) fail(`The RPC for ${net.name} is on another chain.`);
  return {
    net,
    client,
    owner: createWalletClient({ chain: net.chain, transport, account: ownerAccount }),
    agent: createWalletClient({ chain: net.chain, transport, account: agentAccount }),
    token: d.testUsd,
  };
}

async function sendTx(client: PublicClient, who: Agent, to: Address, data: Hex, value = 0n) {
  const hash = await who.sendTransaction({ to, data, value } as never);
  const r = await client.waitForTransactionReceipt({ hash });
  if (r.status !== "success") fail(`A transaction failed: ${hash}.`);
  return hash;
}

const mintAbi = [
  { type: "function", name: "mint", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
] as const;

/** The owner's demo vault on this chain, made with its first budget and the shared link if it isn't there yet. */
async function ensureVault(s: Omit<Side, "vault">): Promise<Address> {
  const factory = dep.chains[s.net.id].factory;
  const existing = await s.client.readContract({ address: factory, abi: sharedFactoryAbi, functionName: "vaultOf", args: [ownerAccount.address] });
  if (existing !== zeroAddress) return getAddress(existing);
  const block = await s.client.getBlock();
  const enc = (functionName: string, args: unknown[]) => encodeFunctionData({ abi: sharedVaultAbi as Abi, functionName, args });
  const setup = [
    enc("setAgent", [agentAccount.address, block.timestamp + 90n * 86400n]),
    // Each vault alone would allow the whole shared cap in one day.
    enc("setTokenLimit", [agentAccount.address, s.token, capUsd / 10n ** 12n, capUsd / 10n ** 12n]),
    enc("setRecipientAllowed", [recipient, true]),
    enc("setSharedBudget", [capUsd]),
  ];
  await sendTx(
    s.client,
    s.owner,
    factory,
    encodeFunctionData({
      abi: sharedFactoryAbi,
      functionName: "createVaultWithSetup",
      args: [PLACEHOLDER_PQ_HASH, ownerAccount.address, zeroAddress, setup],
    }),
  );
  const made = await s.client.readContract({ address: factory, abi: sharedFactoryAbi, functionName: "vaultOf", args: [ownerAccount.address] });
  console.log(`Made the demo vault on ${s.net.name}: ${made}.`);
  return getAddress(made);
}

// Set up both sides: vaults, tUSD in them, and gas for the agent.
const sides: Side[] = [];
for (const net of VAULT_NETWORKS) {
  const s = await connect(net);
  const vault = await ensureVault(s);
  const want = (capUsd / 10n ** 12n) * 2n;
  const held = await s.client.readContract({ address: s.token, abi: mintAbi, functionName: "balanceOf", args: [vault] });
  if (held < want) {
    await sendTx(s.client, s.owner, s.token, encodeFunctionData({ abi: mintAbi, functionName: "mint", args: [vault, want - held] }));
  }
  const gas = await s.client.getBalance({ address: agentAccount.address });
  if (gas < parseEther("0.002")) {
    await sendTx(s.client, s.owner, agentAccount.address, "0x", parseEther("0.003") - gas);
  }
  sides.push({ ...s, vault });
  console.log(`${net.name}: vault ${vault}, agent ${agentAccount.address} has ${formatEther(await s.client.getBalance({ address: agentAccount.address }))} ETH.`);
}

const lasna = createPublicClient({ chain: LEDGER_NETWORK.chain, transport: http(LEDGER_NETWORK.rpcUrl) }) as PublicClient;
const ledger = dep.ledger.address;
const readTotals = async () => {
  const [spent, cap] = await Promise.all([
    lasna.readContract({ address: ledger, abi: sharedLedgerAbi, functionName: "spentToday", args: [ownerAccount.address] }),
    lasna.readContract({ address: ledger, abi: sharedLedgerAbi, functionName: "groupCap", args: [ownerAccount.address] }),
  ]);
  return { spent, cap };
};

interface Leg {
  network: string;
  amount: string;
  request: Hex;
  answer?: Hex;
  outcome: SharedAnswer["outcome"];
  seconds?: number;
}
interface Round {
  round: number;
  leftBeforeUsd: string;
  legs: Leg[];
  onePassedOneRefused: boolean;
}

const results: Round[] = [];
let { spent, cap } = await readTotals();
if (cap === 0n) cap = capUsd; // the ledger learns the cap with the first request
for (let r = 1; r <= rounds; r++) {
  const left = cap > spent ? cap - spent : 0n;
  const amount = (left * 6n) / 10n / 10n ** 12n; // 60% of what's left, in tUSD units (6 decimals)
  if (amount < 10_000n) {
    console.log("Less than a cent would be asked for, so today's rounds are done.");
    break;
  }
  console.log(`Round ${r}: $${formatUnits(left, 18)} left today; asking $${formatUnits(amount, 6)} on both chains at once.`);
  const asked: SharedRequest[] = await Promise.all(
    sides.map((s) => sharedPay(s.client, s.agent, { vault: s.vault, token: s.token, to: recipient, amount })),
  );
  const answers = await Promise.all(
    sides.map((s, i) => waitForSharedAnswer(s.client, s.vault, asked[i], { timeoutMs: 300_000, pollMs: 2_000 })),
  );
  const legs: Leg[] = sides.map((s, i) => ({
    network: s.net.name,
    amount: formatUnits(amount, 6),
    request: asked[i].hash,
    answer: answers[i].hash,
    outcome: answers[i].outcome,
    seconds: answers[i].seconds,
  }));
  const done = answers.filter((a) => a.outcome === "done").length;
  const refused = answers.filter((a) => a.outcome === "refused").length;
  results.push({ round: r, leftBeforeUsd: formatUnits(left, 18), legs, onePassedOneRefused: done === 1 && refused === 1 });
  for (const l of legs) console.log(`  ${l.network}: ${l.outcome}${l.seconds !== undefined ? ` after ${l.seconds} s` : ""}`);
  ({ spent, cap } = await readTotals());
  if (spent > cap) fail(`The ledger counts $${formatUnits(spent, 18)} against a cap of $${formatUnits(cap, 18)}.`);
}

const paidOnChains = await Promise.all(
  sides.map((s) => s.client.readContract({ address: s.token, abi: mintAbi, functionName: "balanceOf", args: [recipient] })),
);
const secondsAll = results.flatMap((r) => r.legs.map((l) => l.seconds)).filter((x): x is number => x !== undefined).sort((a, b) => a - b);
const median = secondsAll.length ? secondsAll[Math.floor(secondsAll.length / 2)] : undefined;
const out = {
  ledger,
  owner: ownerAccount.address,
  agent: agentAccount.address,
  recipient,
  vaults: Object.fromEntries(sides.map((s) => [s.net.id, s.vault])),
  sharedCapUsd: formatUnits(cap, 18),
  spentTodayUsd: formatUnits(spent, 18),
  roundsRun: results.length,
  roundsOnePassedOneRefused: results.filter((r) => r.onePassedOneRefused).length,
  medianAnswerSeconds: median,
  rounds: results,
  recipientTotalsAllTime: Object.fromEntries(sides.map((s, i) => [s.net.id, formatUnits(paidOnChains[i], 6)])),
  ranAt: new Date().toISOString(),
};
console.log(JSON.stringify(out, null, 2));
if (process.env.OUT_FILE) fs.writeFileSync(process.env.OUT_FILE, `${JSON.stringify(out, null, 2)}\n`);

const tx = (net: VaultNetwork | undefined, h?: Hex) => (h && net ? `[${h.slice(0, 10)}…](${net.explorer}/tx/${h})` : "none");
const netOf = (name: string) => VAULT_NETWORKS.find((n) => n.name === name);
const rows = results
  .flatMap((r) =>
    r.legs.map(
      (l) =>
        `| ${r.round} | $${l.amount} | ${l.network} | ${l.outcome} | ${l.seconds ?? "?"} s | ${tx(netOf(l.network), l.request)} | ${tx(netOf(l.network), l.answer)} |`,
    ),
  )
  .join("\n");
const summary = `## Shared budget demo

**${out.roundsOnePassedOneRefused} of ${out.roundsRun} rounds** had exactly one request approved and one refused, as they should. The shared total today is $${out.spentTodayUsd} of a $${out.sharedCapUsd} cap, read from the ledger on ${LEDGER_NETWORK.name}. Median time from request to answer: ${median ?? "?"} s, measured between block timestamps.

| Round | Asked on each chain | Chain | Answer | Time | Request | Answer tx |
| --- | --- | --- | --- | --- | --- | --- |
${rows}

Each vault alone allows $${out.sharedCapUsd} a day, so only the ledger keeps the two chains together under the cap. Test networks only.
`;
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
if (out.roundsOnePassedOneRefused !== out.roundsRun) fail("Some rounds didn't end with one approved and one refused. See the table.");
