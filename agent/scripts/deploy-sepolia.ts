// Deploys the vault factory to Arbitrum Sepolia next to the verifier that cargo-stylus deployed,
// then checks both on-chain. Run by .github/workflows/deploy-sepolia.yml.
//
//   DEPLOYER_KEY      key of a test-only wallet (from the repo secret; never printed)
//   VERIFIER_ADDRESS  the Stylus verifier's address
//   RPC_URL           optional; defaults to the public Arbitrum Sepolia RPC
//   OUT_FILE          optional; where to write the addresses as JSON

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type Hex, type PublicClient, createPublicClient, createWalletClient, formatEther, getAddress, http, parseEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { arbitrumSepolia } from "viem/chains";
import { type Vector, checkVerifier, deployFactoryAndCheck, readArtifact } from "../src/deploy.ts";
import { mlDsaSigner, newPqKey } from "../src/owner.ts";

const ARBITRUM_SEPOLIA = 421614;
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "../..");

function fail(msg: string): never {
  console.error(`::error::${msg}`);
  process.exit(1);
}

const key = process.env.DEPLOYER_KEY?.trim();
if (!key || !/^(0x)?[0-9a-fA-F]{64}$/.test(key)) fail("DEPLOYER_KEY is missing or isn't a 32-byte hex key.");
const verifierEnv = process.env.VERIFIER_ADDRESS;
if (!verifierEnv || !/^0x[0-9a-fA-F]{40}$/.test(verifierEnv)) fail("VERIFIER_ADDRESS is missing.");
const verifier = getAddress(verifierEnv);
const rpcUrl = process.env.RPC_URL || "https://sepolia-rollup.arbitrum.io/rpc";

const transport = http(rpcUrl);
const client = createPublicClient({ chain: arbitrumSepolia, transport }) as PublicClient;
const chainId = await client.getChainId();
if (chainId !== ARBITRUM_SEPOLIA) fail(`The RPC is on chain ${chainId}, not Arbitrum Sepolia (${ARBITRUM_SEPOLIA}). Stopping.`);

const account = privateKeyToAccount((key.startsWith("0x") ? key : `0x${key}`) as Hex);
const deployer = createWalletClient({ chain: arbitrumSepolia, transport, account });
const balance = await client.getBalance({ address: account.address });
console.log(`Deployer ${account.address} has ${formatEther(balance)} test ETH.`);
if (balance < parseEther("0.002")) fail("The deployer needs at least 0.002 Arbitrum Sepolia ETH for this step.");

const code = await client.getCode({ address: verifier });
if (!code || code === "0x") fail(`No contract at the verifier address ${verifier}.`);

// 1. The verifier answers test vectors correctly on-chain.
const vectors: Vector[] = JSON.parse(fs.readFileSync(path.join(root, "pq-verifier/tests/noble-vectors.json"), "utf8"));
const picked = [...vectors.filter((v) => v.valid).slice(0, 3), ...vectors.filter((v) => !v.valid).slice(0, 3)];
const results = await checkVerifier(client, verifier, picked);
const vectorsOk = results.every((r) => r.got === r.expected);
console.log(`Verifier test vectors: ${results.filter((r) => r.got === r.expected).length}/${results.length} match.`);
if (!vectorsOk) fail("The deployed verifier gave a wrong answer on a test vector. Stopping before the factory.");

// 2. Factory, a throwaway vault and one real post-quantum owner action.
// The ML-DSA key below exists only for this check and is thrown away when the run ends.
const pqKey = newPqKey(randomBytes(32));
const vaultDir = path.join(root, "vault");
const result = await deployFactoryAndCheck(client, deployer, {
  verifier,
  factoryArtifact: readArtifact(vaultDir, "contracts/AgentBudgetVaultFactory.sol/AgentBudgetVaultFactory.json"),
  pq: { publicKey: pqKey.publicKey, keyHash: pqKey.keyHash, sign: mlDsaSigner(pqKey.secretKey) },
});
if (!result.brokenSignatureRejected) fail("A broken post-quantum signature was not rejected.");

const out = {
  network: "Arbitrum Sepolia",
  chainId,
  verifier,
  factory: result.factory,
  demoVault: result.demoVault,
  ownerActionTx: result.ownerActionTx,
  ownerActionGas: result.ownerActionGas.toString(),
  verifierVectors: `${results.length}/${results.length}`,
  deployedAt: new Date().toISOString(),
};
console.log(JSON.stringify(out, null, 2));
if (process.env.OUT_FILE) fs.writeFileSync(process.env.OUT_FILE, `${JSON.stringify(out, null, 2)}\n`);

const link = (a: string, kind = "address") => `[\`${a}\`](https://sepolia.arbiscan.io/${kind}/${a})`;
const summary = `## Deployed to Arbitrum Sepolia

| Contract | Address |
| --- | --- |
| Post-quantum verifier (Stylus) | ${link(verifier)} |
| Vault factory | ${link(result.factory)} |
| Demo vault (owned by the test wallet) | ${link(result.demoVault)} |

**Checks on-chain**

- The verifier gave the right answer on ${results.length} of ${results.length} ML-DSA-44 test vectors.
- An owner action signed with a real ML-DSA-44 key went through: ${link(result.ownerActionTx, "tx")}, ${result.ownerActionGas} gas.
- The same action with a broken signature was refused.

Test network only. Nothing here holds real funds.
`;
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
else console.log(summary);
