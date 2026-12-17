// The plain-EVM ML-DSA-44 verifier (vault/contracts/pq) on Hardhat's in-process chain:
// the NIST ACVP, Wycheproof and noble test vectors through the adapter the vault uses, the code-hash pin,
// degenerate keys, and a real vault with a real post-quantum owner signature.
// Run `npx hardhat build` in ../vault first.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import {
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
  bytesToHex,
  createPublicClient,
  createWalletClient,
  custom,
  hexToBytes,
  keccak256,
  stringToBytes,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hardhat } from "viem/chains";
import { type Vector, checkVerifier, deployFactoryAndCheck } from "../src/deploy.ts";
import { PQ_CONTEXT, mlDsaSigner } from "../src/owner.ts";
import {
  PK_SIZE,
  deployEvmVerifier,
  deployRawCode,
  evmVaultKey,
  isDegenerateKey,
  prepareBlob,
  registerPqKeyFromSeed,
} from "../src/pqblob.ts";
import type { Agent } from "../src/vault.ts";

const vaultDir = fileURLToPath(new URL("../../vault/", import.meta.url));
const vectorsDir = fileURLToPath(new URL("../../pq-verifier/tests/", import.meta.url));
const OWNER = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

function artifact(rel: string) {
  const j = JSON.parse(fs.readFileSync(path.join(vaultDir, "artifacts", rel), "utf8"));
  return { abi: j.abi as Abi, bytecode: j.bytecode as Hex };
}
const load = (f: string): Vector[] => JSON.parse(fs.readFileSync(path.join(vectorsDir, f), "utf8"));
const h = (s: string) => (s.startsWith("0x") ? s : `0x${s}`) as Hex;

const adapterAbi = [
  {
    type: "function",
    name: "verifyWithContext",
    stateMutability: "view",
    inputs: [
      { name: "publicKey", type: "bytes" },
      { name: "message", type: "bytes" },
      { name: "context", type: "bytes" },
      { name: "signature", type: "bytes" },
    ],
    outputs: [{ type: "bool" }],
  },
] as const;

let client: PublicClient;
let owner: Agent;
let verifier: Address;
const blobs = new Map<string, Hex>(); // public key hex -> vault key

// The vault key for a test vector's public key, deploying its blob the first time.
async function keyFor(pkHex: string): Promise<Hex | undefined> {
  const pk = hexToBytes(h(pkHex.toLowerCase()));
  if (pk.length !== PK_SIZE) return undefined; // can't be registered, so it can't verify
  const k = bytesToHex(pk);
  if (!blobs.has(k)) {
    const { address, codehash } = await deployRawCode(client, owner, prepareBlob(pk));
    blobs.set(k, evmVaultKey(address, codehash));
  }
  return blobs.get(k);
}

before(async () => {
  process.chdir(vaultDir);
  const hhEntry = pathToFileURL(path.join(vaultDir, "node_modules/hardhat/dist/src/index.js")).href;
  const { default: hre } = await import(hhEntry);
  const connection = await hre.network.connect();
  const transport = custom(connection.provider);
  client = createPublicClient({ chain: hardhat, transport }) as PublicClient;
  owner = createWalletClient({ chain: hardhat, transport, account: privateKeyToAccount(OWNER) });
  await connection.provider.request({
    method: "hardhat_setBalance",
    params: [owner.account.address, "0x56BC75E2D63100000"],
  });
  const stack = await deployEvmVerifier(client, owner, {
    helperCode: hexToBytes(h(fs.readFileSync(path.join(vaultDir, "pq-helpers/f1600_170.hex"), "utf8").trim())),
    inner: artifact("contracts/pq/MLDSA44Verifier.sol/MLDSA44Verifier.json"),
    adapter: artifact("contracts/MlDsaEvmVerifier.sol/MlDsaEvmVerifier.json"),
  });
  verifier = stack.verifier;
});

after(() => {
  process.chdir(path.dirname(fileURLToPath(import.meta.url)));
});

async function runVectors(vectors: Vector[]) {
  const wrong: string[] = [];
  const registrable = [];
  for (const v of vectors) {
    const key = await keyFor(v.pk);
    if (key === undefined) {
      if (v.valid) wrong.push(`${v.case}: valid but its key can't be registered`);
      continue;
    }
    registrable.push({ ...v, pk: key });
  }
  for (const r of await checkVerifier(client, verifier, registrable)) {
    if (r.got !== r.expected) wrong.push(`${r.case}: expected ${r.expected}, got ${r.got}`);
  }
  return wrong;
}

describe("EVM ML-DSA-44 verifier", () => {
  it("matches all 15 NIST ACVP signature-verification vectors", async () => {
    assert.deepEqual(await runVectors(load("acvp-mldsa44-sigver.json")), []);
  });

  it("matches all 129 noble vectors, with and without context strings", async () => {
    const vectors = load("noble-vectors.json");
    assert.equal(vectors.length, 129);
    assert.deepEqual(await runVectors(vectors), []);
  });

  it("matches all 180 Wycheproof ML-DSA-44 verification cases", async () => {
    const vectors = load("wycheproof-mldsa44-verify.json") as (Vector & { flags: string[] })[];
    assert.equal(vectors.length, 180);
    assert.deepEqual(await runVectors(vectors), []);
    // Wycheproof's "zero public key" cases verify, because anyone can sign for such a key.
    // The owner tools refuse to register one (src/pqblob.ts). The vault itself only stores the
    // key's hash, so it can't check this on-chain (see Known limits in SECURITY.md).
    const zeroKeys = new Set(vectors.filter((v) => v.flags.includes("ZeroPublicKey")).map((v) => v.pk));
    assert.ok(zeroKeys.size > 0);
    for (const pk of zeroKeys) {
      const bytes = hexToBytes(h(pk.toLowerCase()));
      if (bytes.length === PK_SIZE) assert.equal(isDegenerateKey(bytes), true, `zero key ${pk.slice(0, 16)}… not refused`);
    }
  });

  it("refuses a key whose blob code doesn't match the pinned hash", async () => {
    const { secretKey, publicKey } = ml_dsa44.keygen(new Uint8Array(32).fill(7));
    const msg = stringToBytes("hello");
    const sig = bytesToHex(ml_dsa44.sign(msg, secretKey, { context: stringToBytes(PQ_CONTEXT) }));
    const key = (await keyFor(bytesToHex(publicKey))) as Hex;
    const call = (pk: Hex) =>
      client.readContract({
        address: verifier,
        abi: adapterAbi,
        functionName: "verifyWithContext",
        args: [pk, bytesToHex(msg), bytesToHex(stringToBytes(PQ_CONTEXT)), sig],
      });
    assert.equal(await call(key), true);
    const wrongHash = `${key.slice(0, 66)}${keccak256("0x00").slice(2)}` as Hex;
    assert.equal(await call(wrongHash), false);
    assert.equal(await call(`${key}00` as Hex), false, "exactly 64 bytes");
    // Another key's blob under this key's pin: refused, because the code hash differs.
    const other = (await keyFor(bytesToHex(ml_dsa44.keygen(new Uint8Array(32).fill(8)).publicKey))) as Hex;
    assert.equal(await call(`${other.slice(0, 66)}${key.slice(66)}` as Hex), false);
  });

  it("refuses degenerate keys anyone could sign for", async () => {
    const zero = new Uint8Array(PK_SIZE); // t1 = 0 everywhere
    const max = new Uint8Array(PK_SIZE).fill(0xff); // t1 = 1023 everywhere
    max.fill(0, 0, 32);
    assert.equal(isDegenerateKey(zero), true);
    assert.equal(isDegenerateKey(max), true);
    for (let i = 0; i < 5; i++) {
      assert.equal(isDegenerateKey(ml_dsa44.keygen(new Uint8Array(32).fill(i + 1)).publicKey), false);
    }
  });

  it("runs a real vault: owner action with a real ML-DSA-44 signature, broken one refused", async () => {
    const pq = await registerPqKeyFromSeed(client, owner, new Uint8Array(32).fill(42));
    const r = await deployFactoryAndCheck(client, owner, {
      verifier,
      factoryArtifact: artifact("contracts/AgentBudgetVaultFactory.sol/AgentBudgetVaultFactory.json"),
      pq: { publicKey: pq.vaultKey, keyHash: pq.keyHash, sign: mlDsaSigner(pq.secretKey) },
    });
    assert.equal(r.brokenSignatureRejected, true);
    assert.equal(r.firstBudgetAtOnce, true);
    console.log(`  blob deploy: ${pq.blobGas} gas; owner action with the EVM verifier: ${r.ownerActionGas} gas`);
    assert.ok(r.ownerActionGas < 3_000_000n);
  });
});
