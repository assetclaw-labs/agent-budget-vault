// Owner-side helpers: make the post-quantum key, compute what to sign, and send owner actions.
//
// An owner action needs two things: the transaction comes from the owner's wallet, and it
// carries an ML-DSA-44 signature over actionDigest(). The secret key never leaves the caller.

import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import {
  type Address,
  type ContractFunctionArgs,
  type ContractFunctionName,
  type Hex,
  type PublicClient,
  bytesToHex,
  encodeAbiParameters,
  encodeFunctionData,
  hexToBytes,
  keccak256,
  parseEventLogs,
  stringToBytes,
  stringToHex,
} from "viem";
import { vaultAbi } from "./abi.ts";
import type { Agent } from "./vault.ts";

export const PQ_CONTEXT = "AssetClaw agent vault v1";
export const OP_ACTION = keccak256(stringToHex("OWNER_ACTION"));

export interface PqKey {
  publicKey: Hex;
  secretKey: Uint8Array;
  /** What the vault stores: keccak256(publicKey). */
  keyHash: Hex;
}

/** Makes an ML-DSA-44 key. Pass a 32-byte seed to make it again later; keep the seed secret. */
export function newPqKey(seed?: Uint8Array): PqKey {
  const { publicKey, secretKey } = ml_dsa44.keygen(seed);
  const pk = bytesToHex(publicKey);
  return { publicKey: pk, secretKey, keyHash: keccak256(pk) };
}

type SettingName = Exclude<
  ContractFunctionName<typeof vaultAbi, "nonpayable">,
  | "pay"
  | "execute"
  | "ownerAction"
  | "executeQueued"
  | "cancelQueued"
  | "pause"
  | "revokeAgentNow"
  | "startPqKeyRecovery"
  | "startWalletRecovery"
  | "cancelRecovery"
  | "cancelRecoveryWithPq"
  | "finishRecovery"
>;

/** Encodes a setting change, for example encodeAction("setTokenLimit", [agent, token, cap, dailyCap]). */
export function encodeAction<N extends SettingName>(
  functionName: N,
  args: ContractFunctionArgs<typeof vaultAbi, "nonpayable", N>,
): Hex {
  return encodeFunctionData({ abi: vaultAbi, functionName, args } as never);
}

/** The 32 bytes the owner signs. Matches the vault's actionDigest(). */
export function actionDigest(chainId: number | bigint, vault: Address, nonce: bigint, action: Hex): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "uint256" }, { type: "address" }, { type: "uint256" }, { type: "bytes32" }],
      [OP_ACTION, BigInt(chainId), vault, nonce, keccak256(action)],
    ),
  );
}

export type PqSigner = (digest: Hex) => Hex | Promise<Hex>;

/** Signs a digest with ML-DSA-44 and the vault's context string. */
export function mlDsaSigner(secretKey: Uint8Array): (digest: Hex) => Hex {
  return (digest) =>
    bytesToHex(ml_dsa44.sign(hexToBytes(digest), secretKey, { context: stringToBytes(PQ_CONTEXT) }));
}

export function verifyOwnerSignature(publicKey: Hex, digest: Hex, signature: Hex): boolean {
  return ml_dsa44.verify(hexToBytes(signature), hexToBytes(digest), hexToBytes(publicKey), {
    context: stringToBytes(PQ_CONTEXT),
  });
}

export interface OwnerActionResult {
  hash: Hex;
  /** Set when the change loosens limits and waits 48 hours; pass it to executeQueued(). */
  queued?: { id: Hex; nonce: bigint; readyAt: number; action: Hex };
}

/**
 * Sends an owner action from the owner's wallet with a post-quantum signature. Checks the
 * locally computed digest against the vault's own before signing.
 */
export async function ownerAction(
  client: PublicClient,
  owner: Agent,
  args: { vault: Address; action: Hex; publicKey: Hex; sign: PqSigner },
): Promise<OwnerActionResult> {
  const [nonce, chainId] = await Promise.all([
    client.readContract({ address: args.vault, abi: vaultAbi, functionName: "nonce" }),
    client.getChainId(),
  ]);
  const digest = actionDigest(chainId, args.vault, nonce, args.action);
  const onChain = await client.readContract({
    address: args.vault,
    abi: vaultAbi,
    functionName: "actionDigest",
    args: [args.action, nonce],
  });
  if (onChain !== digest) throw new Error("The vault computes a different digest; not signing.");
  const signature = await args.sign(digest);
  const { request } = await client.simulateContract({
    account: owner.account,
    address: args.vault,
    abi: vaultAbi,
    functionName: "ownerAction",
    args: [args.action, args.publicKey, signature],
  });
  const hash = await owner.writeContract(request);
  const receipt = await client.waitForTransactionReceipt({ hash });
  const [q] = parseEventLogs({ abi: vaultAbi, eventName: "ActionQueued", logs: receipt.logs });
  return q
    ? { hash, queued: { id: q.args.id, nonce: q.args.nonce, readyAt: Number(q.args.eta), action: q.args.action } }
    : { hash };
}

/** Runs a queued change once its 48 hours are up. Anyone can send this. */
export async function executeQueued(
  client: PublicClient,
  sender: Agent,
  vault: Address,
  queued: { nonce: bigint; action: Hex },
): Promise<Hex> {
  const { request } = await client.simulateContract({
    account: sender.account,
    address: vault,
    abi: vaultAbi,
    functionName: "executeQueued",
    args: [queued.nonce, queued.action],
  });
  const hash = await sender.writeContract(request);
  await client.waitForTransactionReceipt({ hash });
  return hash;
}
