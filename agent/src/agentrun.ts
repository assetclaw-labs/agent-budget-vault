// The agent run: a scripted agent spends from a real vault on a test network, inside the
// limits its owner set, and is refused when it tries to go past them.
//
// With a factory of VERSION 2 or later, it runs in one go: the vault is created with the
// agent's first budget (add the agent, cap it at 50 tUSD a payment and 100 tUSD a day, and
// approve three wallets) in the same transaction, gets 1,000 tUSD, and the agent spends at once.
//
// With an older factory, it runs in two steps, because the vault makes the owner wait 48 hours
// before any change that loosens limits (adding an agent, raising a cap, approving a wallet):
//
//   1. Set up: a test token, the owner's post-quantum key, the vault, 1,000 tUSD in it, and
//      those five owner changes signed with ML-DSA-44 and queued.
//   2. Spend (any time from 48 hours to 16 days later): run the queued changes, then the
//      agent pays two approved wallets and tries four things the vault must refuse.
//
// Running it again picks up where the last run stopped. Every wallet and key comes from the
// deployer's key plus a label, so nothing new needs to be stored between runs.

import {
  type Account,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type Transport,
  BaseError,
  ContractFunctionRevertedError,
  concat,
  createWalletClient,
  encodeAbiParameters,
  formatUnits,
  getAddress,
  getContractAddress,
  hexToBytes,
  keccak256,
  slice,
  stringToHex,
  zeroAddress,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { factoryAbi, vaultAbi } from "./abi.ts";
import { encodeAction, executeQueued, mlDsaSigner, ownerAction } from "./owner.ts";
import { deployRawCode, evmVaultKey, isDegenerateKey, prepareBlob } from "./pqblob.ts";
import { type Agent, VaultRuleError, pay, readBudget } from "./vault.ts";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";

export const TUSD = 1_000_000n; // 6 decimals
export const LIMITS = {
  minted: 1_000n * TUSD,
  perPayment: 50n * TUSD,
  perDay: 100n * TUSD,
  payment: 40n * TUSD,
  overPaymentCap: 60n * TUSD,
};
/** The agent's access ends here unless the env sets another time: Mar 31, 2027, 00:00 UTC. */
export const DEFAULT_AGENT_EXPIRY = 1_806_451_200n;

const tokenAbi = [
  { type: "function", name: "mint", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
] as const;

export interface RunWallets {
  owner: Agent;
  agent: Agent;
  /** A wallet that is not the vault's agent, for the "not an agent" refusal. */
  stranger: Agent;
  pqSeed: Uint8Array;
  payees: [Address, Address, Address];
  /** A wallet the owner never approved. */
  unknownWallet: Address;
}

function derive(deployerKey: Hex, label: string, what: string): Hex {
  return keccak256(concat([deployerKey, stringToHex(`AssetClaw agent run ${label}: ${what}`)]));
}

/** Every wallet and key for the run, made again the same way from the deployer's key each time. */
export function deriveWallets(chain: Chain, transport: Transport, deployerKey: Hex, label = "v1"): RunWallets {
  const wallet = (what: string) =>
    createWalletClient({ chain, transport, account: privateKeyToAccount(derive(deployerKey, label, what)) }) as Agent;
  const addr = (what: string) => getAddress(slice(derive(deployerKey, label, what), 12));
  return {
    owner: wallet("owner"),
    agent: wallet("agent"),
    stranger: wallet("stranger"),
    pqSeed: hexToBytes(derive(deployerKey, label, "post-quantum key seed")),
    payees: [addr("payee 1"), addr("payee 2"), addr("payee 3")],
    unknownWallet: addr("unknown wallet"),
  };
}

export interface RunContext {
  client: PublicClient;
  deployer: Agent;
  factory: Address;
  tokenArtifact: { abi: readonly unknown[]; bytecode: Hex };
  wallets: RunWallets;
  agentExpiry?: bigint;
  /** Give the vault its first budget when creating it. Default: when the factory supports it. */
  firstBudgetAtCreation?: boolean;
  log?: (line: string) => void;
}

export interface Payment {
  to: Address;
  amount: bigint;
  hash: Hex;
}
export interface Refusal {
  what: string;
  /** What the agent's own tool said before sending anything. */
  toolSaid: string;
  /** The vault's own error in a dry run of the same call (no gas spent). */
  vaultSaid: string;
}
export interface RunReport {
  step: "set-up" | "waiting" | "spent";
  vault: Address;
  token: Address;
  agent: Address;
  owner: Address;
  payees: Address[];
  unknownWallet: Address;
  /** Unix seconds when the queued changes can run. */
  readyAt?: number;
  /** The vault was created with the agent's budget already in place. */
  budgetAtCreation?: boolean;
  createTx?: Hex;
  queuedTxs: Hex[];
  executedTxs: Hex[];
  payments: Payment[];
  refusals: Refusal[];
  availableBefore?: bigint;
  availableAfter?: bigint;
  vaultBalanceAfter?: bigint;
  /** tUSD put in the vault: 1,000, or less when the factory's launch cap is lower. */
  minted?: bigint;
}

/** The five owner changes the run queues, in nonce order 0 to 4. Same bytes every run. */
export function setupActions(w: RunWallets, token: Address, expiry: bigint): Hex[] {
  return [
    encodeAction("setAgent", [w.agent.account.address, expiry]),
    encodeAction("setTokenLimit", [w.agent.account.address, token, LIMITS.perPayment, LIMITS.perDay]),
    ...w.payees.map((p) => encodeAction("setRecipientAllowed", [p, true])),
  ];
}

const queueId = (nonce: bigint, action: Hex) =>
  keccak256(encodeAbiParameters([{ type: "uint256" }, { type: "bytes" }], [nonce, action]));

/** The vault's custom error name for a call that reverts, from a dry run. */
async function vaultError(client: PublicClient, from: Address, vault: Address, args: readonly [Address, Address, bigint]) {
  try {
    await client.simulateContract({ account: from, address: vault, abi: vaultAbi, functionName: "pay", args });
    return "accepted (this is a bug)";
  } catch (e) {
    if (e instanceof BaseError) {
      const r = e.walk((x) => x instanceof ContractFunctionRevertedError);
      if (r instanceof ContractFunctionRevertedError && r.data?.errorName) return r.data.errorName;
    }
    return `reverted (${(e as Error).message.split("\n")[0]})`;
  }
}

async function topUp(ctx: RunContext, who: Agent, gas: bigint) {
  const price = await ctx.client.getGasPrice();
  const want = gas * price * 2n;
  const has = await ctx.client.getBalance({ address: who.account.address });
  if (has >= want) return;
  const hash = await ctx.deployer.sendTransaction({ to: who.account.address, value: want - has } as never);
  await ctx.client.waitForTransactionReceipt({ hash });
}

/**
 * How much tUSD to put in a new vault. A factory with a launch cap (VERSION 3) stops agents
 * while a vault holds more than the cap, so the run puts in at most the cap, and the test token
 * has to be one of the factory's launch stablecoins.
 */
export async function amountToMint(client: PublicClient, factory: Address, token: Address): Promise<bigint> {
  if ((await factoryVersion(client, factory)) < 3n) return LIMITS.minted;
  const [cap, tokens] = await Promise.all([
    client.readContract({ address: factory, abi: factoryAbi, functionName: "launchCap" }),
    client.readContract({ address: factory, abi: factoryAbi, functionName: "launchTokens" }),
  ]);
  if (cap === 0n) return LIMITS.minted;
  if (!tokens.some((t) => getAddress(t) === getAddress(token))) {
    throw new Error(
      `This factory's launch cap allows only ${tokens.join(", ")}, and the run's test token is ${token}. Deploy the factory with ${token} in launch_tokens, or use another factory.`,
    );
  }
  const capInTusd = cap / 10n ** 12n; // the cap counts dollars with 18 decimals; tUSD has 6
  return capInTusd < LIMITS.minted ? capInTusd : LIMITS.minted;
}

/** The factory's VERSION; the first factories had none and count as 1. */
export async function factoryVersion(client: PublicClient, factory: Address): Promise<bigint> {
  try {
    return await client.readContract({ address: factory, abi: factoryAbi, functionName: "VERSION" });
  } catch {
    return 1n;
  }
}

/** Runs whichever step comes next and reports what it did. */
export async function runAgent(ctx: RunContext): Promise<RunReport> {
  const { client, wallets: w } = ctx;
  const log = ctx.log ?? (() => {});
  const ownerAddr = w.owner.account.address;
  const token = getContractAddress({ from: ownerAddr, nonce: 0n });
  const blobAt = getContractAddress({ from: ownerAddr, nonce: 1n });
  const expiry = ctx.agentExpiry ?? DEFAULT_AGENT_EXPIRY;
  const actions = setupActions(w, token, expiry);
  const report: RunReport = {
    step: "set-up",
    vault: zeroAddress,
    token,
    agent: w.agent.account.address,
    owner: ownerAddr,
    payees: [...w.payees],
    unknownWallet: w.unknownWallet,
    queuedTxs: [],
    executedTxs: [],
    payments: [],
    refusals: [],
  };

  const pk = ml_dsa44.keygen(w.pqSeed);
  if (isDegenerateKey(pk.publicKey)) throw new Error("The derived post-quantum key is degenerate. Use another label.");
  const sign = mlDsaSigner(pk.secretKey);

  let vault = getAddress(
    await client.readContract({ address: ctx.factory, abi: factoryAbi, functionName: "vaultOf", args: [ownerAddr] }),
  );

  // ---- Step 1: set up -------------------------------------------------------------------
  if (vault === zeroAddress) {
    log(`Setting up. Owner ${ownerAddr}, agent ${w.agent.account.address}.`);
    // Checked first, so a factory whose launch cap doesn't allow tUSD costs the run nothing.
    const minted = await amountToMint(client, ctx.factory, token);
    await topUp(ctx, w.owner, 22_000_000n);
    let n = BigInt(await client.getTransactionCount({ address: ownerAddr }));
    const hasCode = async (a: Address) => ((await client.getCode({ address: a })) ?? "0x") !== "0x";
    const outOfStep = () =>
      new Error("The run's owner wallet is out of step with this script. Run again with a new label (OWNER_LABEL=v2).");

    if (n === 0n) {
      const hash = await w.owner.deployContract({ abi: ctx.tokenArtifact.abi, bytecode: ctx.tokenArtifact.bytecode } as never);
      await client.waitForTransactionReceipt({ hash });
      n = 1n;
      log(`Deployed the test token tUSD at ${token}.`);
    }
    if (!(await hasCode(token))) throw outOfStep();

    if (n === 1n) {
      await deployRawCode(client, w.owner, prepareBlob(pk.publicKey));
      n = 2n;
      log(`Stored the owner's post-quantum public key at ${blobAt}.`);
    }
    if (!(await hasCode(blobAt))) throw outOfStep();
    const blobHash = keccak256((await client.getCode({ address: blobAt })) as Hex);
    const vaultKey = evmVaultKey(blobAt, blobHash);

    const atCreation = ctx.firstBudgetAtCreation ?? (await factoryVersion(client, ctx.factory)) >= 2n;
    const { request } = atCreation
      ? await client.simulateContract({
          account: w.owner.account,
          address: ctx.factory,
          abi: factoryAbi,
          functionName: "createVaultWithSetup",
          args: [keccak256(vaultKey), ownerAddr, zeroAddress, actions],
        })
      : await client.simulateContract({
          account: w.owner.account,
          address: ctx.factory,
          abi: factoryAbi,
          functionName: "createVault",
          args: [keccak256(vaultKey), ownerAddr, zeroAddress],
        });
    const createTx = await w.owner.writeContract(request as never);
    await client.waitForTransactionReceipt({ hash: createTx });
    vault = getAddress(
      await client.readContract({ address: ctx.factory, abi: factoryAbi, functionName: "vaultOf", args: [ownerAddr] }),
    );
    report.vault = vault;
    report.createTx = createTx;
    if (atCreation) {
      report.budgetAtCreation = true;
      log(`Created the vault at ${vault} with the agent's budget already in place.`);
    } else {
      log(`Created the vault at ${vault}.`);
    }

    // Anyone can mint the test token, so the owner just mints straight into the vault.
    const mint = await w.owner.writeContract({
      address: token,
      abi: tokenAbi,
      functionName: "mint",
      args: [vault, minted],
    } as never);
    await client.waitForTransactionReceipt({ hash: mint });
    report.minted = minted;
    log(`Put ${formatUnits(minted, 6)} tUSD in the vault.`);

    if (!atCreation) {
      for (const action of actions) {
        const r = await ownerAction(client, w.owner, { vault, action, publicKey: vaultKey, sign });
        if (!r.queued) throw new Error("A loosening change ran at once; the vault should have queued it.");
        report.queuedTxs.push(r.hash);
        report.readyAt = r.queued.readyAt;
      }
      log(`Queued ${actions.length} owner changes, each signed with ML-DSA-44. They can run after ${iso(report.readyAt)}.`);
      return report;
    }
  }
  report.vault = vault;

  // ---- Waiting, or run the queued changes ----------------------------------------------
  // A vault created with its budget used no owner signature for it: nonce 0, agent active.
  const nonce = await client.readContract({ address: vault, abi: vaultAbi, functionName: "nonce" });
  const [agentActive] = await client.readContract({ address: vault, abi: vaultAbi, functionName: "agents", args: [w.agent.account.address] });
  if (nonce === 0n && agentActive) {
    report.budgetAtCreation = true;
  } else if (nonce < BigInt(actions.length)) {
    throw new Error(
      `The vault has only ${nonce} of the ${actions.length} owner changes queued. A set-up run stopped part way; ` +
        "run again with a new label (OWNER_LABEL=v2).",
    );
  }
  const now = (await client.getBlock()).timestamp;
  const pending: { nonce: bigint; action: Hex; eta: bigint }[] = [];
  for (let i = 0; i < actions.length; i++) {
    const [eta] = await client.readContract({
      address: vault,
      abi: vaultAbi,
      functionName: "queued",
      args: [queueId(BigInt(i), actions[i])],
    });
    if (eta !== 0n) pending.push({ nonce: BigInt(i), action: actions[i], eta: BigInt(eta) });
  }
  if (pending.length > 0) {
    const readyAt = pending.reduce((m, p) => (p.eta > m ? p.eta : m), 0n);
    report.readyAt = Number(readyAt);
    if (now < readyAt) {
      report.step = "waiting";
      log(`The owner's changes are still in their 48-hour wait. They can run after ${iso(report.readyAt)}.`);
      return report;
    }
    await topUp(ctx, w.owner, 1_500_000n);
    for (const p of pending) report.executedTxs.push(await executeQueued(client, w.owner, vault, p));
    log(`Ran the ${pending.length} queued owner changes.`);
  }

  // ---- Step 2: the agent spends --------------------------------------------------------
  report.step = "spent";
  await topUp(ctx, w.agent, 600_000n);
  const before = await readBudget(client, vault, w.agent.account.address, token);
  report.availableBefore = before.available;
  log(`The agent can spend ${formatUnits(before.available, 6)} tUSD right now.`);

  let left = before.available;
  for (const to of w.payees.slice(0, 2)) {
    if (left < LIMITS.payment) break;
    const hash = await pay(client, w.agent, { vault, token, to, amount: LIMITS.payment });
    report.payments.push({ to, amount: LIMITS.payment, hash });
    left -= LIMITS.payment;
    log(`Paid ${formatUnits(LIMITS.payment, 6)} tUSD to approved wallet ${to}.`);
  }

  const tryBoth = async (what: string, from: Agent, to: Address, amount: bigint) => {
    let toolSaid = "sent (this is a bug)";
    try {
      await pay(client, from, { vault, token, to, amount });
    } catch (e) {
      toolSaid = e instanceof VaultRuleError ? e.message : `failed: ${(e as Error).message.split("\n")[0]}`;
    }
    const vaultSaid = await vaultError(client, from.account.address, vault, [token, to, amount]);
    report.refusals.push({ what, toolSaid, vaultSaid });
    log(`Refused, as it should be: ${what}. Vault error: ${vaultSaid}.`);
  };
  // `left` is under 50 tUSD here, so one more than it is over today's budget but within the
  // per-payment cap.
  await tryBoth(`pay approved wallet 3 ${formatUnits(left + TUSD, 6)} tUSD, 1 tUSD more than is left today`, w.agent, w.payees[2], left + TUSD);
  await tryBoth("pay 1 tUSD to a wallet the owner never approved", w.agent, w.unknownWallet, TUSD);
  await tryBoth(`pay approved wallet 1 ${formatUnits(LIMITS.overPaymentCap, 6)} tUSD at once, over the 50 tUSD cap per payment`, w.agent, w.payees[0], LIMITS.overPaymentCap);
  await tryBoth("a wallet that isn't the vault's agent tries to pay 1 tUSD", w.stranger, w.payees[0], TUSD);

  const after = await readBudget(client, vault, w.agent.account.address, token);
  report.availableAfter = after.available;
  report.vaultBalanceAfter = after.vaultBalance;
  return report;
}

export function iso(unix?: number) {
  return unix === undefined ? "?" : new Date(unix * 1000).toISOString().replace(".000Z", "Z");
}
