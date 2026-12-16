// The plain-EVM post-quantum verifier (vault/contracts/pq, from Fireblocks Labs, MIT) reads an
// owner's ML-DSA-44 key from a "blob" contract: the 1312-byte public key expanded off-chain and
// deployed once as plain code (about 4.1M gas, once per key).
//
// This file builds that blob (a TypeScript port of upstream prepare/prepare.py), refuses keys
// that would let anyone forge signatures, deploys the blob, and gives the 64 bytes the vault
// uses as the owner's "public key": abi.encode(blobAddress, blobCodehash).
//
// Upstream's docs/SAFETY.md section 3.1 asks the registrant to (1) build the blob from a genuine
// 1312-byte key, (2) refuse degenerate keys, ideally by deriving the key from its KeyGen seed,
// and (3) pin the blob by EXTCODEHASH. registerPqKeyFromSeed() does (1) and (2) from the seed,
// and MlDsaEvmVerifier.sol does (3).

import { shake128, shake256 } from "@noble/hashes/sha3.js";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import {
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
  bytesToHex,
  encodeAbiParameters,
  getAddress,
  keccak256,
  numberToHex,
} from "viem";
import type { Agent } from "./vault.ts";

const Q = 8380417;
const N = 256;
const D = 13;
const K = 4;
const L = 4;
const GAMMA2 = (Q - 1) / 88;

export const PK_SIZE = 1312;
export const BLOB_SIZE = 20545;

// ------------------------------------------------------------------ NTT (FIPS 204 Alg. 41)

const ZETAS = (() => {
  const brv8 = (i: number) => parseInt(i.toString(2).padStart(8, "0").split("").reverse().join(""), 2);
  const q = BigInt(Q);
  const pow = (b: bigint, e: number) => {
    let r = 1n;
    let x = b % q;
    let n = e;
    while (n > 0) {
      if (n & 1) r = (r * x) % q;
      x = (x * x) % q;
      n >>= 1;
    }
    return r;
  };
  return Array.from({ length: 256 }, (_, i) => Number(pow(1753n, brv8(i))));
})();

const mulmod = (a: number, b: number) => Number((BigInt(a) * BigInt(b)) % BigInt(Q));
const mod = (a: number) => ((a % Q) + Q) % Q;

function ntt(a: number[]): number[] {
  const w = a.slice();
  let m = 0;
  for (let len = 128; len >= 1; len >>= 1) {
    for (let start = 0; start < N; start += 2 * len) {
      const z = ZETAS[++m];
      for (let j = start; j < start + len; j++) {
        const t = mulmod(z, w[j + len]);
        w[j + len] = mod(w[j] - t);
        w[j] = mod(w[j] + t);
      }
    }
  }
  return w;
}

// ------------------------------------------------------------------ ExpandA (FIPS 204 Alg. 30, 32)

function rejNttPoly(seed: Uint8Array): number[] {
  for (let want = 3 * N + 96; ; want *= 2) {
    const buf = shake128(seed, { dkLen: want });
    const out: number[] = [];
    for (let i = 0; i + 3 <= buf.length && out.length < N; i += 3) {
      const v = buf[i] | (buf[i + 1] << 8) | ((buf[i + 2] & 0x7f) << 16);
      if (v < Q) out.push(v);
    }
    if (out.length === N) return out;
  }
}

function expandA(rho: Uint8Array): number[][][] {
  return Array.from({ length: K }, (_, i) =>
    Array.from({ length: L }, (_, j) => {
      const seed = new Uint8Array(34);
      seed.set(rho);
      seed[32] = j;
      seed[33] = i;
      return rejNttPoly(seed);
    }),
  );
}

// ------------------------------------------------------------------ pkDecode (FIPS 204 Alg. 23)

function pkDecode(pk: Uint8Array): { rho: Uint8Array; t1: number[][] } {
  if (pk.length !== PK_SIZE) throw new Error(`An ML-DSA-44 public key is ${PK_SIZE} bytes, not ${pk.length}.`);
  const t1: number[][] = [];
  for (let r = 0; r < K; r++) {
    const chunk = pk.subarray(32 + 320 * r, 32 + 320 * (r + 1));
    const row: number[] = [];
    for (let i = 0; i < N; i++) {
      const bit = 10 * i;
      const byte = bit >> 3;
      const word = chunk[byte] | (chunk[byte + 1] << 8) | ((chunk[byte + 2] ?? 0) << 16);
      row.push((word >> (bit & 7)) & 0x3ff);
    }
    t1.push(row);
  }
  return { rho: pk.slice(0, 32), t1 };
}

// 32 words of 8 x 32-bit fields: coefficient 8w+s at bit 32*s of word w, words big-endian.
function compact32(coeffs: number[]): Uint8Array {
  const out = new Uint8Array(32 * 32);
  for (let w = 0; w < 32; w++) {
    for (let s = 0; s < 8; s++) {
      const c = coeffs[8 * w + s];
      const off = w * 32 + 31 - 4 * s; // big-endian word: lowest field in the last 4 bytes
      out[off] = c & 0xff;
      out[off - 1] = (c >>> 8) & 0xff;
      out[off - 2] = (c >>> 16) & 0xff;
      out[off - 3] = (c >>> 24) & 0xff;
    }
  }
  return out;
}

/** Builds the 20,545-byte blob for a 1312-byte ML-DSA-44 public key (port of upstream prepare.py). */
export function prepareBlob(pk: Uint8Array): Uint8Array {
  const { rho, t1 } = pkDecode(pk);
  const aHat = expandA(rho);
  const t1Hat = t1.map((row) => ntt(row.map((c) => (c << D) % Q)));
  const blob = new Uint8Array(BLOB_SIZE);
  blob[0] = 0x00; // EIP-3541: deployed code must not start with 0xEF
  let off = 1;
  blob.set(shake256(pk, { dkLen: 64 }), off);
  off += 64;
  for (let i = 0; i < K; i++) {
    blob.set(compact32(t1Hat[i]), off);
    off += 1024;
  }
  for (let i = 0; i < K; i++) {
    for (let j = 0; j < L; j++) {
      blob.set(compact32(aHat[i][j]), off);
      off += 1024;
    }
  }
  if (off !== BLOB_SIZE) throw new Error("blob size");
  return blob;
}

/**
 * Upstream SAFETY.md 3.1 (2)(i): a key is refused unless at least half of its t1 coefficients
 * have a large centred lift. Keys made by ML-DSA KeyGen pass with overwhelming probability;
 * hand-made keys such as t1 = 0 or t1 = 1023 everywhere (which anyone can sign for) fail.
 */
export function isDegenerateKey(pk: Uint8Array): boolean {
  const { t1 } = pkDecode(pk);
  let big = 0;
  for (const row of t1) {
    for (const v of row) {
      const t = (v << D) % Q;
      const lift = t > Math.floor(Q / 2) ? t - Q : t;
      if (Math.abs(lift) > GAMMA2) big++;
    }
  }
  return big < (K * N) / 2;
}

// ------------------------------------------------------------------ deploying raw code

/** Init code that deploys `code` byte for byte: PUSH2 len, DUP1, PUSH1 12, PUSH1 0, CODECOPY, PUSH1 0, RETURN. */
export function rawInitCode(code: Uint8Array): Hex {
  if (code.length > 0xffff) throw new Error("code too long");
  return `0x61${numberToHex(code.length, { size: 2 }).slice(2)}80600c6000396000f3${bytesToHex(code).slice(2)}` as Hex;
}

/** Deploys plain code and checks that what landed on-chain is exactly that code. */
export async function deployRawCode(
  client: PublicClient,
  deployer: Agent,
  code: Uint8Array,
): Promise<{ address: Address; codehash: Hex; gasUsed: bigint }> {
  const hash = await deployer.sendTransaction({ data: rawInitCode(code), to: null } as never);
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success" || !receipt.contractAddress) throw new Error("Raw code deploy failed.");
  const address = getAddress(receipt.contractAddress);
  const onChain = await client.getCode({ address });
  const codehash = keccak256(code);
  if (!onChain || keccak256(onChain) !== codehash) throw new Error(`The code at ${address} isn't what was sent.`);
  return { address, codehash, gasUsed: receipt.gasUsed };
}

/** The 64 bytes the vault gets as the owner's post-quantum "public key" with MlDsaEvmVerifier. */
export function evmVaultKey(blob: Address, codehash: Hex): Hex {
  return encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [blob, codehash]);
}

export interface RegisteredPqKey {
  /** The standard 1312-byte ML-DSA-44 public key. */
  publicKey: Hex;
  secretKey: Uint8Array;
  blob: Address;
  blobCodehash: Hex;
  /** Pass this as `publicKey` in ownerAction(). */
  vaultKey: Hex;
  /** What the vault stores: keccak256(vaultKey). */
  keyHash: Hex;
  blobGas: bigint;
}

/**
 * Makes the owner's ML-DSA-44 key from a 32-byte seed (keep the seed secret), checks it, and
 * deploys its blob. Deriving the key from the seed here is what makes the key genuine
 * (upstream SAFETY.md 3.1 (2)(ii)); the degenerate-key check is an extra floor.
 */
export async function registerPqKeyFromSeed(
  client: PublicClient,
  deployer: Agent,
  seed: Uint8Array,
): Promise<RegisteredPqKey> {
  if (seed.length !== 32) throw new Error("The seed must be 32 bytes.");
  const { publicKey, secretKey } = ml_dsa44.keygen(seed);
  if (isDegenerateKey(publicKey)) throw new Error("This key is degenerate; refusing to register it.");
  const { address, codehash, gasUsed } = await deployRawCode(client, deployer, prepareBlob(publicKey));
  const vaultKey = evmVaultKey(address, codehash);
  return {
    publicKey: bytesToHex(publicKey),
    secretKey,
    blob: address,
    blobCodehash: codehash,
    vaultKey,
    keyHash: keccak256(vaultKey),
    blobGas: gasUsed,
  };
}

export interface EvmVerifierStack {
  helper: Address;
  inner: Address;
  verifier: Address;
}

/**
 * Deploys the shared Keccak helper (raw code), the ML-DSA-44 verifier and the adapter the vault
 * talks to. Pass `helper` to reuse a helper that's already on the chain.
 */
export async function deployEvmVerifier(
  client: PublicClient,
  deployer: Agent,
  artifacts: { helperCode: Uint8Array; inner: { abi: Abi; bytecode: Hex }; adapter: { abi: Abi; bytecode: Hex } },
): Promise<EvmVerifierStack> {
  const helper = (await deployRawCode(client, deployer, artifacts.helperCode)).address;
  const deploy = async (a: { abi: Abi; bytecode: Hex }, args: unknown[]) => {
    const hash = await deployer.deployContract({ abi: a.abi, bytecode: a.bytecode, args } as never);
    const r = await client.waitForTransactionReceipt({ hash });
    if (r.status !== "success" || !r.contractAddress) throw new Error("Contract deploy failed.");
    return getAddress(r.contractAddress);
  };
  const inner = await deploy(artifacts.inner, [helper]);
  const verifier = await deploy(artifacts.adapter, [inner]);
  return { helper, inner, verifier };
}
