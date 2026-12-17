// Deploys the vault factory next to an already deployed post-quantum verifier, then proves the
// whole owner flow on-chain: a throwaway vault, one owner action signed with a real ML-DSA-44
// key, and one with a broken signature that must fail.

import fs from "node:fs";
import path from "node:path";
import {
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
  getAddress,
  hexToBytes,
  bytesToHex,
} from "viem";
import { factoryAbi, vaultAbi } from "./abi.ts";
import { type PqSigner, actionDigest, encodeAction, ownerAction } from "./owner.ts";
import type { Agent } from "./vault.ts";

const verifierAbi = [
  {
    type: "function",
    name: "verifyWithContext",
    stateMutability: "view",
    inputs: [
      { name: "public_key", type: "bytes" },
      { name: "message", type: "bytes" },
      { name: "context", type: "bytes" },
      { name: "signature", type: "bytes" },
    ],
    outputs: [{ type: "bool" }],
  },
] as const;

export interface Vector {
  case: string;
  pk: string;
  msg: string;
  ctx: string;
  sig: string;
  valid: boolean;
}

const h = (s: string) => (s.startsWith("0x") ? s : `0x${s}`) as Hex;

/** Runs test vectors against the deployed verifier with eth_call. Returns how many matched. */
export async function checkVerifier(client: PublicClient, verifier: Address, vectors: Vector[]) {
  const results = [];
  for (const v of vectors) {
    const got = await client.readContract({
      address: verifier,
      abi: verifierAbi,
      functionName: "verifyWithContext",
      args: [h(v.pk), h(v.msg), h(v.ctx), h(v.sig)],
    });
    results.push({ case: v.case, expected: v.valid, got });
  }
  return results;
}

export interface DeployResult {
  factory: Address;
  demoVault: Address;
  ownerActionTx: Hex;
  ownerActionGas: bigint;
  brokenSignatureRejected: boolean;
  /** The demo vault was created with a wallet already approved, in the same transaction. */
  firstBudgetAtOnce: boolean;
  /** The launch cap (dollars, 18 decimals) and stablecoins the factory and demo vault report back. */
  launchCap: bigint;
  launchTokens: Address[];
}

export async function deployFactoryAndCheck(
  client: PublicClient,
  deployer: Agent,
  args: {
    verifier: Address;
    factoryArtifact: { abi: Abi; bytecode: Hex };
    /** AssetClaw's launch cap in dollars with 18 decimals; 0 for none. Fixed for good at deploy. */
    launchCap?: bigint;
    launchTokens?: Address[];
    pq: { publicKey: Hex; keyHash: Hex; sign: PqSigner };
  },
): Promise<DeployResult> {
  const me = deployer.account.address;
  const deployHash = await deployer.deployContract({
    abi: args.factoryArtifact.abi,
    bytecode: args.factoryArtifact.bytecode,
    args: [args.verifier, args.launchCap ?? 0n, args.launchTokens ?? []],
  } as never);
  const deployReceipt = await client.waitForTransactionReceipt({ hash: deployHash });
  if (deployReceipt.status !== "success" || !deployReceipt.contractAddress) throw new Error("Factory deploy failed.");
  const factory = getAddress(deployReceipt.contractAddress);

  // The demo vault gets a first budget at creation: one approved wallet, live at once.
  const DEAD = "0x000000000000000000000000000000000000dEaD";
  const { request } = await client.simulateContract({
    account: deployer.account,
    address: factory,
    abi: factoryAbi,
    functionName: "createVaultWithSetup",
    args: [args.pq.keyHash, me, "0x0000000000000000000000000000000000000000", [encodeAction("setRecipientAllowed", [DEAD, true])]],
  });
  const createHash = await deployer.writeContract(request);
  await client.waitForTransactionReceipt({ hash: createHash });
  const demoVault = getAddress(
    await client.readContract({ address: factory, abi: factoryAbi, functionName: "vaultOf", args: [me] }),
  );

  const firstBudgetAtOnce = await client.readContract({
    address: demoVault,
    abi: vaultAbi,
    functionName: "allowedRecipients",
    args: [DEAD],
  });

  // Removing that wallet tightens the rules, so it runs at once and needs no wait.
  const action = encodeAction("setRecipientAllowed", [DEAD, false]);

  // A broken signature must be refused.
  const nonce = await client.readContract({ address: demoVault, abi: vaultAbi, functionName: "nonce" });
  const digest = actionDigest(await client.getChainId(), demoVault, nonce, action);
  const good = hexToBytes(await args.pq.sign(digest));
  good[10] ^= 1;
  let brokenSignatureRejected = false;
  try {
    await client.simulateContract({
      account: deployer.account,
      address: demoVault,
      abi: vaultAbi,
      functionName: "ownerAction",
      args: [action, args.pq.publicKey, bytesToHex(good)],
    });
  } catch (e) {
    brokenSignatureRejected = String((e as Error).message).includes("BadPqSignature");
  }

  const r = await ownerAction(client, deployer, {
    vault: demoVault,
    action,
    publicKey: args.pq.publicKey,
    sign: args.pq.sign,
  });
  const receipt = await client.waitForTransactionReceipt({ hash: r.hash });
  if (receipt.status !== "success") throw new Error("The signed owner action failed.");

  const removed = !(await client.readContract({
    address: demoVault,
    abi: vaultAbi,
    functionName: "allowedRecipients",
    args: [DEAD],
  }));
  return {
    factory,
    demoVault,
    ownerActionTx: r.hash,
    ownerActionGas: receipt.gasUsed,
    brokenSignatureRejected,
    firstBudgetAtOnce: firstBudgetAtOnce && removed,
    ...(await readLaunchRules(client, factory, demoVault)),
  };
}

export function readArtifact(vaultDir: string, rel: string) {
  const j = JSON.parse(fs.readFileSync(path.join(vaultDir, "artifacts", rel), "utf8"));
  return { abi: j.abi as Abi, bytecode: j.bytecode as Hex };
}

/** Reads the launch rules from the factory and the demo vault, and checks that both agree. */
async function readLaunchRules(client: PublicClient, factory: Address, vault: Address) {
  const [fCap, fTokens, vCap, vTokens] = await Promise.all([
    client.readContract({ address: factory, abi: factoryAbi, functionName: "launchCap" }),
    client.readContract({ address: factory, abi: factoryAbi, functionName: "launchTokens" }),
    client.readContract({ address: vault, abi: vaultAbi, functionName: "launchCap" }),
    client.readContract({ address: vault, abi: vaultAbi, functionName: "launchTokens" }),
  ]);
  if (fCap !== vCap || fTokens.join() !== vTokens.join()) {
    throw new Error("The demo vault's launch rules don't match the factory's.");
  }
  return { launchCap: fCap, launchTokens: fTokens.map((t) => getAddress(t)) };
}

/**
 * Reads LAUNCH_CAP (whole dollars, 0 or blank for none) and LAUNCH_TOKENS (comma-separated
 * addresses). Returns an error message instead of throwing, so scripts can stop cleanly.
 */
export function parseLaunchRules(
  capText: string | undefined,
  tokensText: string | undefined,
): { cap: bigint; tokens: Address[] } | string {
  const capT = (capText ?? "").trim() || "0";
  if (!/^[0-9]{1,12}$/.test(capT)) return "LAUNCH_CAP must be a whole number of dollars, like 500.";
  const tokens = (tokensText ?? "")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  for (const t of tokens) if (!/^0x[0-9a-fA-F]{40}$/.test(t)) return `LAUNCH_TOKENS has ${t}, which isn't an address.`;
  const cap = BigInt(capT) * 10n ** 18n;
  if (cap === 0n && tokens.length > 0) return "LAUNCH_TOKENS must be empty when LAUNCH_CAP is 0.";
  if (cap > 0n && tokens.length === 0) return "A launch cap needs at least one stablecoin in LAUNCH_TOKENS.";
  if (tokens.length > 8) return "LAUNCH_TOKENS can list at most 8 stablecoins.";
  const checked = tokens.map((t) => getAddress(t));
  if (new Set(checked).size !== checked.length) return "LAUNCH_TOKENS lists a token twice.";
  return { cap, tokens: checked };
}
