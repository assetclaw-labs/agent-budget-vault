// Volume report: what agents spent through the vaults on each network, per token and UTC
// day, read from the vaults' own events (see src/volume.ts). Reads only; needs no key. Run by
// .github/workflows/volume.yml.
//
//   NETWORKS   optional; comma-separated. Default: the Arbitrum chains (test and real) with a file in
//              deployments/. Real networks are only read here; nothing is sent.
//              BNB Smart Chain testnet's public RPC refuses log reads, so it is left out unless named.
//   OUT_DIR    optional; where to write volume-<network>.json (default: volume/)
//   RPC_URL    optional, with one network only; defaults to the network's public RPC

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type Address, type Hex, type PublicClient, createPublicClient, getAddress, http } from "viem";
import { type VolumeReport, findStartBlock, readVolume } from "../src/volume.ts";
import { MAINNETS, NETWORKS } from "./networks.ts";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
const outDir = path.resolve(process.env.OUT_DIR || path.join(root, "volume"));
const DEFAULT_NETWORKS = "arbitrum-sepolia,robinhood-testnet,arbitrum-one,robinhood";
const wanted = (process.env.NETWORKS?.trim() || DEFAULT_NETWORKS)
  .split(",")
  .map((s) => s.trim())
  .filter((id) => fs.existsSync(path.join(root, "deployments", `${id}.json`)));

const summary: string[] = ["## Agent volume\n"];
let failed = 0;

for (const id of wanted) {
  const net = NETWORKS[id] ?? MAINNETS[id];
  if (!net) {
    console.error(`::error::Unknown network ${id}.`);
    failed++;
    continue;
  }
  try {
    const dep = JSON.parse(fs.readFileSync(path.join(root, "deployments", `${id}.json`), "utf8"));
    const client = createPublicClient({ chain: net.chain, transport: http((wanted.length === 1 && process.env.RPC_URL) || net.rpcUrl) }) as PublicClient;
    const chainId = await client.getChainId();
    if (chainId !== net.chain.id) throw new Error(`the RPC is on chain ${chainId}, not ${net.chain.id}`);
    const factory = getAddress(dep.factory as Address);

    let fromBlock: bigint;
    if (dep.fromBlock !== undefined) fromBlock = BigInt(dep.fromBlock);
    else {
      const receipt = await client.getTransactionReceipt({ hash: dep.ownerActionTx as Hex });
      fromBlock = await findStartBlock(client, factory, getAddress(dep.demoVault as Address), receipt.blockNumber);
    }
    console.log(`${net.name}: reading from block ${fromBlock}.`);
    const v = await readVolume(client, factory, { fromBlock, log: (m) => console.log(`${net.name}: ${m}`) });
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, `volume-${id}.json`), JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x), 2));
    summary.push(section(net.name, net.explorer, v));
    console.log(`${net.name}: ${v.vaults.length} vaults, ${v.rows.length} payments.`);
    // On a real network, keep counting the factories this one replaced: their vaults still hold money.
    const olders: { factory: string; fromBlock?: number }[] = MAINNETS[id]
      ? [...(dep.previousFactory ? [dep.previousFactory] : []), ...(dep.olderFactories ?? [])]
      : [];
    for (const [i, old] of olders.entries()) {
      if (!old?.factory) continue;
      const label = `${net.name} (older factory${olders.length > 1 ? ` ${i + 1}` : ""})`;
      const pv = await readVolume(client, getAddress(old.factory as Address), {
        fromBlock: BigInt(old.fromBlock ?? fromBlock),
        log: (m) => console.log(`${label}: ${m}`),
      });
      const file = i === 0 ? `volume-${id}-previous.json` : `volume-${id}-older-${i}.json`;
      fs.writeFileSync(path.join(outDir, file), JSON.stringify(pv, (_, x) => (typeof x === "bigint" ? x.toString() : x), 2));
      summary.push(section(label, net.explorer, pv));
      console.log(`${label}: ${pv.vaults.length} vaults, ${pv.rows.length} payments.`);
    }
  } catch (e) {
    failed++;
    const msg = (e as Error).message.split("\n")[0];
    console.error(`::error::${net.name}: ${msg}`);
    summary.push(`### ${net.name}\n\nCouldn't read it this time: ${msg}\n`);
  }
}

summary.push(
  "Each payment is counted once, on the chain where it left the vault. Payments the vault refused " +
    "leave nothing on-chain, so they aren't in these totals; the Agent run summary lists them.\n",
);
const text = summary.join("\n");
console.log(text);
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
if (failed === wanted.length) process.exit(1);

function section(name: string, explorer: string, v: VolumeReport) {
  const lines = [`### ${name}\n`, `${v.vaults.length} vaults, ${v.rows.length} agent payments (blocks ${v.fromBlock} to ${v.toBlock}).\n`];
  if (v.days.length === 0) return `${lines.join("\n")}\nNo agent payments yet.\n`;
  lines.push("| Day (UTC) | Token | Payments | Total | Direct | Through a contract | Agents | Vaults |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const d of v.days) {
    lines.push(`| ${d.day} | [${d.symbol.replace(/[^A-Za-z0-9._-]/g, "") || "token"}](${explorer}/address/${d.token}) | ${d.payments} | ${d.amount} | ${d.direct} | ${d.throughContract} | ${d.agents} | ${d.vaults} |`);
  }
  return `${lines.join("\n")}\n`;
}
