// The owner's post-quantum key while the page is open. The seed stays in memory only; what is
// saved (in the browser and as a file) is the encrypted backup.

import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import {
  type Address,
  type Hex,
  type PublicClient,
  encodeAbiParameters,
  getAddress,
  keccak256,
  stringToHex,
} from "viem";
import { vaultAbi } from "../../../agent/src/abi.ts";
import { mlDsaSigner } from "../../../agent/src/owner.ts";
import { deployRawCode, evmVaultKey, isDegenerateKey, prepareBlob } from "../../../agent/src/pqblob.ts";
import type { Agent } from "../../../agent/src/vault.ts";
import type { KeyBackup } from "./backup.ts";

export const OP_WALLET_RECOVERY = keccak256(stringToHex("START_WALLET_RECOVERY"));
export const OP_CANCEL_RECOVERY = keccak256(stringToHex("CANCEL_RECOVERY"));

export interface SessionKey {
  seed: Uint8Array;
  publicKey: Uint8Array;
  secretKey: Uint8Array;
  /** keccak256 of the blob's code: the same on every chain. */
  blobCodehash: Hex;
  backup: KeyBackup;
}

/** A fresh random seed whose key passes the degenerate-key check (a real key always does). */
export function newSeed(): Uint8Array {
  for (;;) {
    const seed = crypto.getRandomValues(new Uint8Array(32));
    if (!isDegenerateKey(ml_dsa44.keygen(seed).publicKey)) return seed;
  }
}

export function openKey(seed: Uint8Array, backup: KeyBackup): SessionKey {
  const { publicKey, secretKey } = ml_dsa44.keygen(seed);
  if (isDegenerateKey(publicKey)) throw new Error("This key is degenerate; it can't own a vault.");
  return { seed, publicKey, secretKey, blobCodehash: keccak256(prepareBlob(publicKey)), backup };
}

export function blobOn(key: SessionKey, chainId: number): Address | undefined {
  const b = key.backup.blobs[String(chainId)];
  return b ? getAddress(b) : undefined;
}

/** What the vault gets as the owner's "public key" on this chain, and its hash. */
export function vaultKeyOn(key: SessionKey, chainId: number): { vaultKey: Hex; keyHash: Hex } | undefined {
  const blob = blobOn(key, chainId);
  if (!blob) return undefined;
  const vaultKey = evmVaultKey(blob, key.blobCodehash);
  return { vaultKey, keyHash: keccak256(vaultKey) };
}

/** Checks that the blob the backup names on this chain holds exactly this key. */
export async function checkBlob(client: PublicClient, key: SessionKey, chainId: number): Promise<boolean> {
  const blob = blobOn(key, chainId);
  if (!blob) return false;
  const code = await client.getCode({ address: blob });
  return !!code && keccak256(code) === key.blobCodehash;
}

/** Deploys the key's blob from the connected wallet (one transaction, about 13 million gas). */
export async function deployBlob(client: PublicClient, wallet: Agent, key: SessionKey): Promise<Address> {
  const { address } = await deployRawCode(client, wallet, prepareBlob(key.publicKey));
  return address;
}

export function sign(key: SessionKey, digest: Hex): Hex {
  return mlDsaSigner(key.secretKey)(digest);
}

function digest(op: Hex, chainId: number, vault: Address, nonce: bigint, payloadHash: Hex): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "uint256" }, { type: "address" }, { type: "uint256" }, { type: "bytes32" }],
      [op, BigInt(chainId), vault, nonce, payloadHash],
    ),
  );
}

/** Signs "move this vault to wallet `newOwner`", after checking the vault computes the same digest. */
export async function signWalletRecovery(
  client: PublicClient,
  key: SessionKey,
  vault: Address,
  newOwner: Address,
): Promise<Hex> {
  const [nonce, chainId] = await Promise.all([
    client.readContract({ address: vault, abi: vaultAbi, functionName: "nonce" }),
    client.getChainId(),
  ]);
  const mine = digest(
    OP_WALLET_RECOVERY,
    chainId,
    vault,
    nonce,
    keccak256(encodeAbiParameters([{ type: "address" }], [newOwner])),
  );
  const theirs = await client.readContract({
    address: vault,
    abi: vaultAbi,
    functionName: "walletRecoveryDigest",
    args: [newOwner, nonce],
  });
  if (mine !== theirs) throw new Error("The vault computes a different digest; not signing.");
  return sign(key, mine);
}

/** Signs "cancel the recovery that is waiting", after the same check. */
export async function signCancelRecovery(client: PublicClient, key: SessionKey, vault: Address): Promise<Hex> {
  const [nonce, chainId, rec] = await Promise.all([
    client.readContract({ address: vault, abi: vaultAbi, functionName: "nonce" }),
    client.getChainId(),
    client.readContract({ address: vault, abi: vaultAbi, functionName: "recovery" }),
  ]);
  const [kind, eta, value] = rec;
  const mine = digest(
    OP_CANCEL_RECOVERY,
    chainId,
    vault,
    nonce,
    keccak256(
      encodeAbiParameters([{ type: "uint8" }, { type: "bytes32" }, { type: "uint64" }], [kind, value, eta]),
    ),
  );
  const theirs = await client.readContract({
    address: vault,
    abi: vaultAbi,
    functionName: "cancelRecoveryDigest",
    args: [nonce],
  });
  if (mine !== theirs) throw new Error("The vault computes a different digest; not signing.");
  return sign(key, mine);
}
