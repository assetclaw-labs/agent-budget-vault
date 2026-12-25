// Deploys the post-quantum verifier (plain EVM, vault/contracts/pq) and the vault factory, then
// checks both on-chain. Run by the test-network deploy workflows and by deploy-mainnet.yml.
//
//   NETWORK           arbitrum-sepolia (default), bsc-testnet or robinhood-testnet; see networks.ts.
//                     arbitrum-one, robinhood or bsc only with CONFIRM_MAINNET (below)
//   CONFIRM_MAINNET   must be "deploy to mainnet" for a real network. A mainnet factory needs a
//                     launch cap, and its stablecoins must be ones listed in networks.ts
//   DEPLOYER_KEY      key of a test-only wallet (from the repo secret; never printed)
//   VERIFIER_ADDRESS  optional; an MlDsaEvmVerifier already deployed by an earlier run, to reuse
//   LAUNCH_CAP        optional; AssetClaw's launch cap in whole dollars (blank or 0: none). Fixed for good
//   LAUNCH_TOKENS     optional; comma-separated stablecoins that count toward the cap (needed with a cap)
//   RPC_URL           optional; defaults to the network's public RPC
//   OUT_FILE          optional; where to write the addresses as JSON

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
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
import { type Vector, checkVerifier, deployFactoryAndCheck, parseLaunchRules, readArtifact } from "../src/deploy.ts";
import { mlDsaSigner } from "../src/owner.ts";
import { leastBalance, mainnetConfirmed, mainnetLaunchProblem, networkFromEnv } from "./networks.ts";
import { PK_SIZE, deployEvmVerifier, deployRawCode, evmVaultKey, prepareBlob, registerPqKeyFromSeed } from "../src/pqblob.ts";

const net = networkFromEnv({ allowMainnet: mainnetConfirmed(process.env.CONFIRM_MAINNET) });
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "../..");

function fail(msg: string): never {
  console.error(`::error::${msg}`);
  process.exit(1);
}

const key = process.env.DEPLOYER_KEY?.trim();
if (!key || !/^(0x)?[0-9a-fA-F]{64}$/.test(key)) fail("DEPLOYER_KEY is missing or isn't a 32-byte hex key.");
const verifierEnv = process.env.VERIFIER_ADDRESS?.trim();
if (verifierEnv && !/^0x[0-9a-fA-F]{40}$/.test(verifierEnv)) fail("VERIFIER_ADDRESS isn't an address.");
const rpcUrl = process.env.RPC_URL || net.rpcUrl;
// On mainnet, a blank token list means every stablecoin listed for the network.
const tokensText =
  process.env.LAUNCH_TOKENS?.trim() || (net.mainnet ? (net.stablecoins ?? []).map((t) => t.address).join(",") : "");
const launch = parseLaunchRules(process.env.LAUNCH_CAP, tokensText);
if (typeof launch === "string") fail(launch);
const launchProblem = mainnetLaunchProblem(net, launch.cap, launch.tokens);
if (launchProblem) fail(launchProblem);

const transport = http(rpcUrl);
const client = createPublicClient({ chain: net.chain, transport }) as PublicClient;
const chainId = await client.getChainId();
if (chainId !== net.chain.id) fail(`The RPC is on chain ${chainId}, not ${net.name} (${net.chain.id}). Stopping.`);

const account = privateKeyToAccount((key.startsWith("0x") ? key : `0x${key}`) as Hex);
const deployer = createWalletClient({ chain: net.chain, transport, account });
const balance = await client.getBalance({ address: account.address });
console.log(`Deployer ${account.address} has ${formatEther(balance)} ${net.coin}.`);
const least = await leastBalance(net, net.minToDeploy, () => client.getGasPrice(), parseEther);
if (balance < least.wei) fail(`The deployer needs at least ${formatEther(least.wei)} ${net.coin}${least.why} for this step.`);

const vaultDir = path.join(root, "vault");

// On mainnet, check each stablecoin on-chain before sending anything: it must be there, with the
// symbol and decimals listed for it.
if (net.mainnet) {
  const meta = [
    { type: "function", name: "symbol", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
    { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
  ] as const;
  for (const t of launch.tokens) {
    const want = (net.stablecoins ?? []).find((x) => x.address.toLowerCase() === t.toLowerCase());
    const [symbol, decimals] = await Promise.all([
      client.readContract({ address: t, abi: meta, functionName: "symbol" }).catch(() => undefined),
      client.readContract({ address: t, abi: meta, functionName: "decimals" }).catch(() => undefined),
    ]);
    // Tether writes its T as the tugrik sign in USD\u20ae0; compare with a plain T either way.
    const plain = (x: string | undefined) => x?.replace(/\u20ae/g, "T");
    if (!want || plain(symbol) !== plain(want.symbol) || decimals !== want.decimals) {
      fail(`${t} reports ${symbol ?? "no symbol"} with ${decimals ?? "no"} decimals, not ${want?.symbol} with ${want?.decimals}. Stopping before anything was sent.`);
    }
    console.log(`Launch stablecoin ${symbol} at ${t}: ${decimals} decimals, as expected.`);
  }
  console.log(`Mainnet deploy to ${net.name}, launch cap $${launch.cap / 10n ** 18n}. Confirmed with the typed words.`);
}

// 1. The verifier: reuse one from an earlier run, or deploy the Keccak helper, the ML-DSA-44
//    verifier and the adapter the vault talks to.
let verifier: Address;
let helper: Address | undefined;
let inner: Address | undefined;
if (verifierEnv) {
  verifier = getAddress(verifierEnv);
  const code = await client.getCode({ address: verifier });
  if (!code || code === "0x") fail(`No contract at the verifier address ${verifier}.`);
  console.log(`Reusing the verifier at ${verifier}.`);
} else {
  const stack = await deployEvmVerifier(client, deployer, {
    helperCode: hexToBytes(`0x${fs.readFileSync(path.join(vaultDir, "pq-helpers/f1600_170.hex"), "utf8").trim()}`),
    inner: readArtifact(vaultDir, "contracts/pq/MLDSA44Verifier.sol/MLDSA44Verifier.json"),
    adapter: readArtifact(vaultDir, "contracts/MlDsaEvmVerifier.sol/MlDsaEvmVerifier.json"),
  });
  ({ verifier, helper, inner } = stack);
  console.log(`Deployed the verifier: helper ${helper}, ML-DSA-44 ${inner}, adapter ${verifier}.`);
}

// 2. It answers test vectors correctly on-chain: two keys from the noble set, each with one
//    valid signature and three that must be refused (wrong message, context or bytes).
const vectors: Vector[] = JSON.parse(fs.readFileSync(path.join(root, "pq-verifier/tests/noble-vectors.json"), "utf8"));
const byKey = new Map<string, Vector[]>();
for (const v of vectors) if (hexToBytes(`0x${v.pk.replace(/^0x/, "")}`).length === PK_SIZE) {
  byKey.set(v.pk, [...(byKey.get(v.pk) ?? []), v]);
}
const groups = [...byKey.values()].filter((g) => g.some((v) => v.valid) && g.some((v) => !v.valid)).slice(0, 2);
const picked: Vector[] = [];
for (const g of groups) {
  const blob = await deployRawCode(client, deployer, prepareBlob(hexToBytes(`0x${g[0].pk.replace(/^0x/, "")}`)));
  for (const v of g) picked.push({ ...v, pk: evmVaultKey(blob.address, blob.codehash) });
}
const results = await checkVerifier(client, verifier, picked);
const vectorsOk = results.every((r) => r.got === r.expected);
console.log(`Verifier test vectors: ${results.filter((r) => r.got === r.expected).length}/${results.length} match.`);
if (!vectorsOk) fail("The deployed verifier gave a wrong answer on a test vector. Stopping before the factory.");

// 3. Factory, a throwaway vault and one real post-quantum owner action.
// The ML-DSA key below exists only for this check and is thrown away when the run ends.
const pqKey = await registerPqKeyFromSeed(client, deployer, randomBytes(32));
const result = await deployFactoryAndCheck(client, deployer, {
  verifier,
  factoryArtifact: readArtifact(vaultDir, "contracts/AgentBudgetVaultFactory.sol/AgentBudgetVaultFactory.json"),
  launchCap: launch.cap,
  launchTokens: launch.tokens,
  pq: { publicKey: pqKey.vaultKey, keyHash: pqKey.keyHash, sign: mlDsaSigner(pqKey.secretKey) },
});
if (!result.brokenSignatureRejected) fail("A broken post-quantum signature was not rejected.");
if (!result.firstBudgetAtOnce) fail("The demo vault's first budget did not take effect at creation.");
if (result.launchCap !== launch.cap || result.launchTokens.join() !== launch.tokens.join()) {
  fail("The factory's launch cap isn't the one asked for.");
}
const capDollars = (result.launchCap / 10n ** 18n).toString();
// Read the version from the deployed factory, so the record can't drift from the contract.
const factoryVersion = Number(
  await client.readContract({
    address: result.factory,
    abi: [{ type: "function", name: "VERSION", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] }] as const,
    functionName: "VERSION",
  }),
);
console.log(`Factory VERSION ${factoryVersion}.`);

const out = {
  network: net.name,
  chainId,
  verifier,
  keccakHelper: helper,
  mlDsa44Verifier: inner,
  demoOwnerKeyBlob: pqKey.blob,
  factory: result.factory,
  factoryVersion,
  launchCapDollars: capDollars,
  launchTokens: result.launchTokens,
  demoVault: result.demoVault,
  ownerActionTx: result.ownerActionTx,
  ownerActionGas: result.ownerActionGas.toString(),
  verifierVectors: `${results.length}/${results.length}`,
  deployedAt: new Date().toISOString(),
};
console.log(JSON.stringify(out, null, 2));
if (process.env.OUT_FILE) fs.writeFileSync(process.env.OUT_FILE, `${JSON.stringify(out, null, 2)}\n`);

const link = (a: string, kind = "address") => `[\`${a}\`](${net.explorer}/${kind}/${a})`;
const summary = `## Deployed to ${net.name}

| Contract | Address |
| --- | --- |
| Post-quantum verifier (the address the vault uses) | ${link(verifier)} |
${inner ? `| ML-DSA-44 verifier (plain EVM) | ${link(inner)} |\n| Keccak helper | ${link(helper as string)} |\n` : ""}| Demo owner's key blob | ${link(pqKey.blob)} |
| Vault factory | ${link(result.factory)} |
| Demo vault (owned by the test wallet) | ${link(result.demoVault)} |

**Launch cap:** ${
  result.launchCap === 0n
    ? "none. Agents can spend whatever their owner allows."
    : `$${capDollars}. Agents can spend only while a vault holds at most that much in ${result.launchTokens.map((t) => link(t)).join(", ")}. It is fixed in this factory for good.`
}

**Checks on-chain**

- The verifier gave the right answer on ${results.length} of ${results.length} ML-DSA-44 test vectors (2 keys, with context strings).
- An owner action signed with a real ML-DSA-44 key went through: ${link(result.ownerActionTx, "tx")}, ${result.ownerActionGas} gas.
- The same action with a broken signature was refused.
- The demo vault was created with one wallet already approved, live in the same transaction, and the signed action above removed it at once.

${
  net.mainnet
    ? "Real network. The demo vault holds no money, and the deploy wallet has no special power over the factory or any vault made from it."
    : "Test network only. Nothing here holds real funds."
}
`;
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
else console.log(summary);
