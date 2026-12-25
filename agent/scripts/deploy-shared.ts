// Deploys the shared daily budget's testnet demo, in Reactive's order:
//   1. SharedBudgetLedger on Reactive's Lasna testnet, funded with lREACT
//   2. on Base Sepolia and Ethereum Sepolia: the post-quantum verifier (or a reused one), a test
//      dollar token (tUSD, worthless), SharedBudgetHub (funded with a little test ETH for
//      callbacks), SharedBudgetVaultFactory (VERSION 7) and hub.bindFactory
//   3. ledger.addHub for both chains, then ledger.lock, so no hub can be added later
// and checks every step on-chain. Run by .github/workflows/deploy-shared-testnet.yml. Test
// networks only: there is no way to point it at a real network.
//
//   DEPLOYER_KEY                    key of a test-only wallet (from the repo secret; never printed)
//   ALLOW_BEFORE_JANUARY            "yes" to deploy the ledger before Jan 1, 2027 (it then won't
//                                   count as new for Reactive's January Builder Rewards)
//   LEDGER_FUNDING                  lREACT sent to the ledger (default 5)
//   HUB_FUNDING                     test ETH sent to each hub for callbacks (default 0.01)
//   CALLBACK_GAS                    gas for each answer (default 2000000)
//   VERIFIER_BASE_SEPOLIA, VERIFIER_ETHEREUM_SEPOLIA   optional verifiers from an earlier run
//   RPC_LASNA, RPC_BASE_SEPOLIA, RPC_ETHEREUM_SEPOLIA  optional RPC overrides
//   OUT_FILE                        where to write the addresses as JSON

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
  createPublicClient,
  createWalletClient,
  formatEther,
  getAddress,
  hexToBytes,
  http,
  parseEther,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sharedFactoryAbi, sharedHubAbi, sharedLedgerAbi } from "../src/abi.ts";
import { readArtifact } from "../src/deploy.ts";
import { deployEvmVerifier } from "../src/pqblob.ts";
import type { Agent } from "../src/vault.ts";
import {
  LEDGER_EARLIEST,
  LEDGER_NETWORK,
  LREACT_FAUCET_HINT,
  type LedgerNetwork,
  type SharedDeployment,
  VAULT_NETWORKS,
  type VaultNetwork,
} from "./shared-networks.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const vaultDir = path.join(here, "../../vault");

function fail(msg: string): never {
  console.error(`::error::${msg}`);
  process.exit(1);
}

const key = process.env.DEPLOYER_KEY?.trim();
if (!key || !/^(0x)?[0-9a-fA-F]{64}$/.test(key)) fail("DEPLOYER_KEY is missing or isn't a 32-byte hex key.");
if (Date.now() < LEDGER_EARLIEST && process.env.ALLOW_BEFORE_JANUARY?.trim().toLowerCase() !== "yes") {
  fail("It's before Jan 1, 2027. The ledger deployed now wouldn't count as new for Reactive's January Builder Rewards. Run again in January, or type yes in allow_before_january.");
}
const num = (v: string | undefined, d: string, what: string) => {
  const t = v?.trim() || d;
  if (!/^\d+(\.\d+)?$/.test(t)) fail(`${what} must be a number, like ${d}.`);
  return t;
};
const ledgerFunding = parseEther(num(process.env.LEDGER_FUNDING, "5", "LEDGER_FUNDING"));
const hubFunding = parseEther(num(process.env.HUB_FUNDING, "0.01", "HUB_FUNDING"));
const callbackGas = BigInt(num(process.env.CALLBACK_GAS, "2000000", "CALLBACK_GAS"));
if (callbackGas < 100_000n || callbackGas > 5_000_000n) fail("CALLBACK_GAS must be between 100000 and 5000000.");

const account = privateKeyToAccount((key.startsWith("0x") ? key : `0x${key}`) as Hex);
const envKey = (n: { id?: string }, prefix: string) => `${prefix}_${(n.id ?? "lasna").toUpperCase().replace(/-/g, "_")}`;

interface Conn {
  client: PublicClient;
  wallet: Agent;
}

async function connect(n: LedgerNetwork & { id?: string }): Promise<Conn> {
  const transport = http(process.env[envKey(n, "RPC")] || n.rpcUrl);
  const client = createPublicClient({ chain: n.chain, transport }) as PublicClient;
  const got = await client.getChainId();
  if (got !== n.chain.id) fail(`The RPC for ${n.name} is on chain ${got}, not ${n.chain.id}. Stopping before anything was sent.`);
  return { client, wallet: createWalletClient({ chain: n.chain, transport, account }) };
}

async function deploy(c: Conn, a: { abi: Abi; bytecode: Hex }, args: unknown[], value = 0n) {
  const hash = await c.wallet.deployContract({ abi: a.abi, bytecode: a.bytecode, args, value } as never);
  const r = await c.client.waitForTransactionReceipt({ hash });
  if (r.status !== "success" || !r.contractAddress) fail(`A deploy failed: ${hash}.`);
  return { address: getAddress(r.contractAddress), hash };
}

async function send(c: Conn, address: Address, abi: Abi, functionName: string, args: unknown[]) {
  const { request } = await c.client.simulateContract({ account, address, abi, functionName, args } as never);
  const hash = await c.wallet.writeContract(request as never);
  const r = await c.client.waitForTransactionReceipt({ hash });
  if (r.status !== "success") fail(`${functionName} failed: ${hash}.`);
  return hash;
}

// 0. Every RPC is the right chain, and the wallet has enough on each, before anything is sent.
const ledgerConn = await connect(LEDGER_NETWORK);
const conns = new Map<string, Conn>();
for (const n of VAULT_NETWORKS) conns.set(n.id, await connect(n));
console.log(`Deployer ${account.address}.`);

const lasnaBalance = await ledgerConn.client.getBalance({ address: account.address });
console.log(`${LEDGER_NETWORK.name}: ${formatEther(lasnaBalance)} ${LEDGER_NETWORK.coin}.`);
if (lasnaBalance < ledgerFunding + parseEther("1")) {
  fail(`The deployer needs at least ${formatEther(ledgerFunding + parseEther("1"))} lREACT on Lasna (the ledger's funding plus 1 for gas). ${LREACT_FAUCET_HINT}`);
}
for (const n of VAULT_NETWORKS) {
  const c = conns.get(n.id) as Conn;
  const reuse = process.env[envKey(n, "VERIFIER")]?.trim();
  // A full run here: verifier stack about 10.3M gas (unless reused), factory about 7M, the rest
  // under 3M. Ask for that at today's gas price plus 30%, plus the hub's funding.
  const gas = (reuse ? 10_000_000n : 20_500_000n) * (await c.client.getGasPrice());
  const least = (gas * 13n) / 10n + hubFunding;
  const bal = await c.client.getBalance({ address: account.address });
  console.log(`${n.name}: ${formatEther(bal)} ${n.coin}; this run needs about ${formatEther(least)}.`);
  if (bal < least) fail(`The deployer needs about ${formatEther(least)} ${n.coin} on ${n.name}. ${n.faucetHint}`);
}

const art = (rel: string) => readArtifact(vaultDir, rel);

// 1. The ledger on Lasna.
const ledger = await deploy(ledgerConn, art("contracts/shared/SharedBudgetLedger.sol/SharedBudgetLedger.json"), [callbackGas], ledgerFunding);
console.log(`Ledger on ${LEDGER_NETWORK.name}: ${ledger.address}.`);

// 2. Each vault chain.
const chains: SharedDeployment["chains"] = {};
for (const n of VAULT_NETWORKS) {
  const c = conns.get(n.id) as Conn;
  const reuse = process.env[envKey(n, "VERIFIER")]?.trim();
  let verifier: Address;
  if (reuse) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(reuse)) fail(`${envKey(n, "VERIFIER")} isn't an address.`);
    verifier = getAddress(reuse);
    const code = await c.client.getCode({ address: verifier });
    if (!code || code === "0x") fail(`No contract at the verifier address ${verifier} on ${n.name}.`);
  } else {
    verifier = (
      await deployEvmVerifier(c.client, c.wallet, {
        helperCode: hexToBytes(`0x${fs.readFileSync(path.join(vaultDir, "pq-helpers/f1600_170.hex"), "utf8").trim()}`),
        inner: art("contracts/pq/MLDSA44Verifier.sol/MLDSA44Verifier.json"),
        adapter: art("contracts/MlDsaEvmVerifier.sol/MlDsaEvmVerifier.json"),
      })
    ).verifier;
  }
  const testUsd = await deploy(c, art("contracts/demo/TestUsd.sol/TestUsd.json"), []);
  const hub = await deploy(
    c,
    art("contracts/shared/SharedBudgetHub.sol/SharedBudgetHub.json"),
    [n.callbackProxy, ledger.address],
    hubFunding,
  );
  const factory = await deploy(c, art("contracts/shared/SharedBudgetVaultFactory.sol/SharedBudgetVaultFactory.json"), [
    verifier,
    0n,
    [],
    hub.address,
    [testUsd.address],
  ]);
  await send(c, hub.address, sharedHubAbi as Abi, "bindFactory", [factory.address]);

  const [version, bound, hubLedger, proxy] = await Promise.all([
    c.client.readContract({ address: factory.address, abi: sharedFactoryAbi, functionName: "VERSION" }),
    c.client.readContract({ address: hub.address, abi: sharedHubAbi, functionName: "factory" }),
    c.client.readContract({ address: hub.address, abi: sharedHubAbi, functionName: "ledger" }),
    c.client.readContract({ address: hub.address, abi: sharedHubAbi, functionName: "serviceProvider" }),
  ]);
  if (version !== 7n) fail(`The factory on ${n.name} reports VERSION ${version}, not 7.`);
  if (getAddress(bound) !== factory.address) fail(`The hub on ${n.name} isn't bound to the factory.`);
  if (getAddress(hubLedger) !== ledger.address) fail(`The hub on ${n.name} points at another ledger.`);
  if (getAddress(proxy) !== getAddress(n.callbackProxy)) fail(`The hub on ${n.name} trusts another callback proxy.`);
  chains[n.id] = {
    network: n.name,
    chainId: n.chain.id,
    callbackProxy: getAddress(n.callbackProxy),
    verifier,
    testUsd: testUsd.address,
    hub: hub.address,
    factory: factory.address,
  };
  console.log(`${n.name}: hub ${hub.address}, factory ${factory.address}, tUSD ${testUsd.address}.`);
}

// 3. The ledger watches both hubs, then locks its list.
for (const n of VAULT_NETWORKS) {
  await send(ledgerConn, ledger.address, sharedLedgerAbi as Abi, "addHub", [BigInt(n.chain.id), chains[n.id].hub]);
}
await send(ledgerConn, ledger.address, sharedLedgerAbi as Abi, "lock", []);
for (const n of VAULT_NETWORKS) {
  const watched = await ledgerConn.client.readContract({
    address: ledger.address,
    abi: sharedLedgerAbi,
    functionName: "hubOf",
    args: [BigInt(n.chain.id)],
  });
  if (getAddress(watched) !== chains[n.id].hub) fail(`The ledger doesn't watch the hub on ${n.name}.`);
}
const locked = await ledgerConn.client.readContract({ address: ledger.address, abi: sharedLedgerAbi, functionName: "locked" });
if (!locked) fail("The ledger's hub list isn't locked.");

const out: SharedDeployment = {
  ledger: {
    network: LEDGER_NETWORK.name,
    chainId: LEDGER_NETWORK.chain.id,
    address: ledger.address,
    deployTx: ledger.hash,
    callbackGasLimit: callbackGas.toString(),
  },
  chains,
  deployedAt: new Date().toISOString(),
};
console.log(JSON.stringify(out, null, 2));
if (process.env.OUT_FILE) fs.writeFileSync(process.env.OUT_FILE, `${JSON.stringify(out, null, 2)}\n`);

const link = (n: { explorer: string }, a: string, kind = "address") => `[\`${a}\`](${n.explorer}/${kind}/${a})`;
const rows = VAULT_NETWORKS.map((n: VaultNetwork) => {
  const c = chains[n.id];
  return `| ${n.name} | hub ${link(n, c.hub)} | factory ${link(n, c.factory)} | tUSD ${link(n, c.testUsd)} |`;
}).join("\n");
const summary = `## Shared budget deployed on test networks

**Ledger** on ${LEDGER_NETWORK.name}: ${link(LEDGER_NETWORK, ledger.address)} (deploy ${link(LEDGER_NETWORK, ledger.hash, "tx")}), funded with ${formatEther(ledgerFunding)} lREACT. It watches both hubs below, and its list is locked.

| Chain | Hub | Factory (VERSION 7) | Test dollar token |
| --- | --- | --- | --- |
${rows}

Each hub holds ${formatEther(hubFunding)} test ETH to pay Reactive for callbacks. Test networks only: nothing here holds real funds.

Next: save the JSON from this run's artifact as \`deployments/shared-testnet.json\`, then run "Shared budget demo".
`;
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
