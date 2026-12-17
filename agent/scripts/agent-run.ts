// The agent run on a test network: a scripted agent spends from a real vault inside its owner's
// limits and is refused past them. See src/agentrun.ts for how it runs. Run by
// .github/workflows/agent-run.yml.
//
//   NETWORK          arbitrum-sepolia (default), bsc-testnet or robinhood-testnet; see networks.ts
//   DEPLOYER_KEY     key of the test-only deploy wallet (from the repo secret; never printed).
//                    It pays the run's gas and every run wallet is made from it.
//   FACTORY_ADDRESS  optional; the vault factory to use. Defaults to deployments/<network>.json.
//   OWNER_LABEL      optional; changes every run wallet, to start a fresh run (default v1)
//   RPC_URL          optional; defaults to the network's public RPC
//   OUT_FILE         optional; where to write the report as JSON

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type Hex, type PublicClient, createPublicClient, createWalletClient, formatEther, formatUnits, getAddress, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { readArtifact } from "../src/deploy.ts";
import { LIMITS, deriveWallets, iso, runAgent } from "../src/agentrun.ts";
import type { Agent } from "../src/vault.ts";
import { NETWORKS, networkFromEnv } from "./networks.ts";

const net = networkFromEnv();
const netId = Object.keys(NETWORKS).find((k) => NETWORKS[k] === net) as string;
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");

function fail(msg: string): never {
  console.error(`::error::${msg}`);
  process.exit(1);
}

const key = process.env.DEPLOYER_KEY?.trim();
if (!key || !/^(0x)?[0-9a-fA-F]{64}$/.test(key)) fail(`${net.secret} is missing or isn't a 32-byte hex key.`);
const deployerKey = (key.startsWith("0x") ? key : `0x${key}`).toLowerCase() as Hex;
const label = process.env.OWNER_LABEL?.trim() || "v1";
if (!/^[A-Za-z0-9._-]{1,32}$/.test(label)) fail("OWNER_LABEL may use letters, digits, dot, dash and underscore, up to 32.");

let factoryEnv = process.env.FACTORY_ADDRESS?.trim();
if (!factoryEnv) {
  const file = path.join(root, "deployments", `${netId}.json`);
  if (!fs.existsSync(file)) fail(`No factory for ${net.name} yet. Run its deploy workflow first, or give a factory address.`);
  factoryEnv = JSON.parse(fs.readFileSync(file, "utf8")).factory as string;
}
if (!/^0x[0-9a-fA-F]{40}$/.test(factoryEnv)) fail("The factory address isn't an address.");
const factory = getAddress(factoryEnv);

const transport = http(process.env.RPC_URL || net.rpcUrl);
const client = createPublicClient({ chain: net.chain, transport }) as PublicClient;
const chainId = await client.getChainId();
if (chainId !== net.chain.id) fail(`The RPC is on chain ${chainId}, not ${net.name} (${net.chain.id}). Stopping.`);
if (((await client.getCode({ address: factory })) ?? "0x") === "0x") fail(`No contract at the factory address ${factory}.`);

const deployer = createWalletClient({ chain: net.chain, transport, account: privateKeyToAccount(deployerKey) }) as Agent;
const startBalance = await client.getBalance({ address: deployer.account.address });
console.log(`Deploy wallet ${deployer.account.address} has ${formatEther(startBalance)} ${net.coin}.`);

const r = await runAgent({
  client,
  deployer,
  factory,
  tokenArtifact: readArtifact(path.join(root, "vault"), "contracts/demo/TestUsd.sol/TestUsd.json"),
  wallets: deriveWallets(net.chain, transport, deployerKey, label),
  agentExpiry: process.env.AGENT_EXPIRY ? BigInt(process.env.AGENT_EXPIRY) : undefined,
  log: (l) => console.log(l),
});

const endBalance = await client.getBalance({ address: deployer.account.address });
const spentCoin = startBalance - endBalance;
console.log(`This run used ${formatEther(spentCoin)} ${net.coin} from the deploy wallet (gas and top-ups).`);

const bugs = r.refusals.filter((x) => /bug/.test(x.toolSaid) || /bug/.test(x.vaultSaid));
const out = { network: net.name, chainId, factory, label, ...r, spentFromDeployWallet: formatEther(spentCoin), at: new Date().toISOString() };
const json = JSON.stringify(out, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2);
console.log(json);
if (process.env.OUT_FILE) fs.writeFileSync(process.env.OUT_FILE, `${json}\n`);

const link = (a: string, kind = "address") => `[\`${a.slice(0, 10)}…\`](${net.explorer}/${kind}/${a})`;
const t = (v?: bigint) => (v === undefined ? "?" : `${formatUnits(v, 6)} tUSD`);
const people = `| Who | Address |
| --- | --- |
| Vault | ${link(r.vault)} |
| Owner (wallet and post-quantum key) | ${link(r.owner)} |
| Agent | ${link(r.agent)} |
| Test token (tUSD, no value) | ${link(r.token)} |
| Approved wallets | ${r.payees.map((p) => link(p)).join(", ")} |
| A wallet the owner never approved | ${link(r.unknownWallet)} |
`;
let summary: string;
if (r.step === "set-up") {
  summary = `## Agent run on ${net.name}: step 1 of 2 done

The vault is set up with ${t(LIMITS.minted)} in it. The owner signed five changes with the post-quantum key: add the agent, cap it at ${t(LIMITS.perPayment)} a payment and ${t(LIMITS.perDay)} a day, and approve three wallets. The vault holds them for 48 hours, as it does any change that loosens limits.

**Run this workflow again after ${iso(r.readyAt)}** (and within 14 days after that) to let the agent spend.

${people}
Owner changes queued: ${r.queuedTxs.map((h) => link(h, "tx")).join(", ")}
`;
} else if (r.step === "waiting") {
  const hours = Math.max(0, Math.ceil(((r.readyAt ?? 0) - Date.now() / 1000) / 3600));
  summary = `## Agent run on ${net.name}: still waiting

The owner's changes are in the vault's 48-hour wait. They can run after **${iso(r.readyAt)}**, about ${hours} hours from now. Nothing was sent.

${people}`;
} else {
  summary = `## Agent run on ${net.name}: the agent spent inside its limits

${r.budgetAtCreation && r.createTx ? `Created the vault with the agent's budget already in place (${link(r.createTx, "tx")}): add the agent, cap it at ${t(LIMITS.perPayment)} a payment and ${t(LIMITS.perDay)} a day, and approve three wallets. The vault was empty then, so this needed no 48-hour wait, and the agent spent in the same run. Any later change that loosens limits still waits 48 hours.\n\n` : ""}${r.executedTxs.length ? `Ran the owner's ${r.executedTxs.length} queued changes: ${r.executedTxs.map((h) => link(h, "tx")).join(", ")}\n\n` : ""}The agent could spend ${t(r.availableBefore)} today (cap ${t(LIMITS.perDay)} a day, ${t(LIMITS.perPayment)} a payment).

**Payments that went through**

| To | Amount | Transaction |
| --- | --- | --- |
${r.payments.map((p) => `| ${link(p.to)} | ${t(p.amount)} | ${link(p.hash, "tx")} |`).join("\n") || "| none | | |"}

**Tries the vault refused** (checked by the agent's tool first, then by the vault itself in a dry run that spends no gas)

| What the agent tried | The agent's tool said | The vault's error |
| --- | --- | --- |
${r.refusals.map((x) => `| ${x.what} | ${x.toolSaid} | \`${x.vaultSaid}\` |`).join("\n")}

Left today: ${t(r.availableAfter)}. In the vault: ${t(r.vaultBalanceAfter)}. The daily budget refills over 24 hours, so a run tomorrow can spend again.

${people}`;
}
summary += `\nThis run used ${formatEther(spentCoin)} ${net.coin} from the deploy wallet. Test network only; tUSD has no value.\n`;
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
else console.log(summary);
if (bugs.length) fail("The vault accepted something it should have refused. See the table above.");
