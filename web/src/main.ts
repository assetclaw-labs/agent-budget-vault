// The Agent budget page: make the owner's post-quantum key, create a vault, give an agent a
// budget, watch what it spends, pause it with one tap, and recover a lost key or wallet.
// Plain DOM: each change re-renders the page from `st`, and buttons carry data-action.

import {
  type Address,
  type Hex,
  BaseError,
  ContractFunctionRevertedError,
  erc20Abi,
  formatUnits,
  getAddress,
  isAddress,
  parseAbi,
  parseUnits,
} from "viem";
import { factoryAbi, vaultAbi } from "../../agent/src/abi.ts";
import { encodeAction, executeQueued, ownerAction } from "../../agent/src/owner.ts";
import { MIN_PASSWORD, type KeyBackup, decryptSeed, encryptSeed, withAddresses } from "./lib/backup.ts";
import {
  type SessionKey,
  blobOn,
  checkBlob,
  deployBlob,
  newSeed,
  openKey,
  sign,
  signCancelRecovery,
  signWalletRecovery,
  vaultKeyOn,
} from "./lib/key.ts";
import { NETWORKS, type Network, TEST_USD_GIFT, addressLink, localNetwork, txLink } from "./lib/networks.ts";
import {
  type VaultView,
  agentNeedsSet,
  amount,
  dollars,
  factoryLaunch,
  factoryVersion,
  knownCall,
  launchDepositProblem,
  loadVault,
  short,
  tokenInfo,
  findVaultOrigin,
  olderVaultOf,
  vaultOf,
  queuedForAgent,
  waitText as wait,
} from "./lib/vault.ts";
import { type Connection, clients, connect, hasWallet, switchTo } from "./lib/wallet.ts";

const BACKUP_STORE = "assetclaw-pq-key-backup";
const testUsdAbi = parseAbi(["function mint(address to, uint256 amount)"]);
const app = document.getElementById("app") as HTMLElement;
const local = localNetwork(location);
const nets: Network[] = local ? [local, ...NETWORKS] : NETWORKS;

/**
 * A link can pick the network with ?net=<id>: ?net=bsc, ?net=arbitrum-one or ?net=robinhood.
 * With none, the page opens on BNB Chain (or on a local chain when one is running).
 */
function startNetwork(): Network {
  const id = new URLSearchParams(location.search).get("net");
  return nets.find((n) => n.id === id) ?? (local ? nets[0] : nets.find((n) => n.id === "bsc") ?? nets[0]);
}

interface Notice {
  kind: "ok" | "err" | "info";
  text: string;
  link?: string;
}

const st: {
  net: Network;
  conn?: Connection;
  key?: SessionKey;
  /** JSON of the backup the owner last downloaded or copied. */
  saved?: string;
  blobOk: boolean;
  vaultAddr?: Address;
  createdBlock?: bigint;
  /** The open vault came from a factory the network's factory replaced. */
  vaultIsOlder?: boolean;
  /** The owner has no vault from the current factory, but has this one from an older factory. */
  olderVault?: Address;
  vault?: VaultView;
  /** Each factory's VERSION, once read: 2 and up take a first budget at creation. */
  versions: Record<string, bigint>;
  /** Each factory's launch cap (dollars, 18 decimals; 0 for none) and stablecoins, once read. */
  launches: Record<string, { cap: bigint; tokens: Address[] }>;
  busy?: string;
  notices: Notice[];
  /** On BNB Chain, the open vault's private payout list fingerprint (zero when none is set). */
  listRoot?: Hex;
} = { net: startNetwork(), blobOk: false, versions: {}, launches: {}, notices: [] };

// ------------------------------------------------------------------ helpers

const esc = (s: unknown) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function when(ts: number) {
  return new Date(ts * 1000).toLocaleString(undefined, {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}


function link(text: string, href: string) {
  return href ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(text)}</a>` : esc(text);
}

function addr(a: string) {
  return `<span class="mono" title="${esc(a)}">${link(short(a), addressLink(st.net, a))}</span>`;
}

function notice(kind: Notice["kind"], text: string, hash?: Hex) {
  st.notices = [{ kind, text, link: hash ? txLink(st.net, hash) : undefined }, ...st.notices].slice(0, 4);
}

const ERRORS: Record<string, string> = {
  NotOwner: "Only the vault's owner wallet can do that.",
  NotOwnerOrGuardian: "Only the owner wallet or the guardian can do that.",
  GuardianCannotCancel: "The guardian can't cancel a change of guardian.",
  TooEarly: "It isn't time yet.",
  Stale: "This change waited more than 14 days after it became ready, so it can no longer run.",
  NotQueued: "That change isn't waiting any more.",
  WrongPqKey: "The post-quantum key doesn't match this vault.",
  BadPqSignature: "The post-quantum signature was refused.",
  NoRecovery: "No recovery is waiting.",
  RecoveryPending: "A recovery is already waiting.",
  VaultExists: "This wallet already has a vault on this network.",
  OverLaunchCap:
    "The vault holds more than its launch cap, so agents can't spend. Withdraw the extra and they can spend again.",
  NotALaunchToken: "While the launch cap applies, agents can only use the vault's launch stablecoins.",
  Paused: "The vault is paused.",
};

function friendly(e: unknown): string {
  if (e instanceof BaseError) {
    const reverted = e.walk((x) => x instanceof ContractFunctionRevertedError) as
      | ContractFunctionRevertedError
      | undefined;
    const name = reverted?.data?.errorName;
    if (name) return ERRORS[name] ?? `The vault refused this (${name}).`;
    if (/rejected|denied/i.test(e.message)) return "You turned the request down in your wallet.";
    return e.shortMessage;
  }
  return e instanceof Error ? e.message : String(e);
}

function requireAddress(v: FormDataEntryValue | null, what: string): Address {
  const s = String(v ?? "").trim();
  if (!isAddress(s)) throw new Error(`${what} isn't a valid address.`);
  return getAddress(s);
}

function backupJson(b: KeyBackup) {
  return JSON.stringify(b, null, 2);
}

function storeBackup(b: KeyBackup) {
  localStorage.setItem(BACKUP_STORE, backupJson(b));
}

function backupSaved() {
  return !!st.key && st.saved === backupJson(st.key.backup);
}

function tokensKey() {
  return `assetclaw-tokens-${st.net.chain.id}-${st.vaultAddr ?? ""}`;
}

function savedTokens(): Address[] {
  try {
    return (JSON.parse(localStorage.getItem(tokensKey()) ?? "[]") as string[]).filter((a) => isAddress(a)).map((a) => getAddress(a));
  } catch {
    return [];
  }
}

function saveToken(t: Address) {
  const all = new Set(savedTokens());
  all.add(t);
  localStorage.setItem(tokensKey(), JSON.stringify([...all]));
}

function io() {
  if (!st.conn) throw new Error("Connect your wallet first.");
  if (st.conn.chainId !== st.net.chain.id) throw new Error(`Your wallet isn't on ${st.net.name}.`);
  return clients(st.conn, st.net);
}

function needKey(): SessionKey {
  if (!st.key) throw new Error("Open your post-quantum key first.");
  return st.key;
}

function needVault(): VaultView {
  if (!st.vault) throw new Error("No vault is open.");
  return st.vault;
}

/** Sends one owner action: owner wallet plus post-quantum signature, checked against the vault. */
async function ownerAct(name: Parameters<typeof encodeAction>[0], args: readonly unknown[]) {
  const key = needKey();
  const vault = needVault();
  const { client, wallet } = io();
  const vk = vaultKeyOn(key, st.net.chain.id);
  if (!vk || vk.keyHash !== vault.pqKeyHash) throw new Error("The key open on this page isn't this vault's key.");
  if (st.conn!.account !== vault.owner) throw new Error("Switch your wallet to the vault's owner wallet.");
  return ownerAction(client, wallet, {
    vault: vault.address,
    action: encodeAction(name, args as never),
    publicKey: vk.vaultKey,
    sign: (d) => sign(key, d),
  });
}

/** A pasted fingerprint: 0x and 64 hex characters, found inside whatever came with it on a phone paste. */
function readFingerprint(raw: FormDataEntryValue | null): Hex | undefined {
  const text = String(raw ?? "").replace(/[\s\u200b-\u200d\ufeff]/g, "");
  if (!text) return undefined;
  const m = text.match(/0x[0-9a-fA-F]{64}/);
  if (m) return m[0] as Hex;
  const hex = (text.match(/[0-9a-fA-F]/g) ?? []).length - (text.includes("0x") ? 1 : 0);
  throw new Error(
    `That isn't a whole fingerprint. It should be 0x and then 64 letters or numbers; what you pasted has about ${hex}. Tap Copy fingerprint on the private payouts page and paste again.`,
  );
}

/** An agent's budget from a form: agent, days, token, perPayment, perDay and wallets. */
async function readBudgetForm(f: FormData, client: ReturnType<typeof io>["client"], now: number) {
  const agent = requireAddress(f.get("agent"), "The agent's wallet");
  if (agent === st.conn?.account) throw new Error("The agent needs its own wallet, not the vault owner's.");
  const token = requireAddress(f.get("token"), "The token");
  const launch = st.vault?.launch ?? st.launches[st.net.factory];
  if (launch && launch.cap > 0n && !launch.tokens.includes(token)) {
    throw new Error(
      `While the launch cap applies, agents can only use ${launch.tokens.map((x) => st.vault?.tokens[x]?.symbol ?? short(x)).join(", ")}.`,
    );
  }
  const t = await tokenInfo(client, token, agent);
  const perPayment = parseUnits(String(f.get("perPayment") ?? "").trim() || "0", t.decimals);
  const perDay = parseUnits(String(f.get("perDay") ?? "").trim() || "0", t.decimals);
  if (perPayment <= 0n || perDay <= 0n) throw new Error("Set both limits above zero.");
  if (perPayment > perDay) throw new Error("The limit per payment can't be more than the limit per day.");
  const days = Number(f.get("days"));
  if (!Number.isInteger(days) || days < 1 || days > 3650) throw new Error("Give the agent between 1 and 3650 days.");
  const wallets = [
    ...new Set(
      String(f.get("wallets") ?? "")
        .split(/[\s,]+/)
        .filter(Boolean)
        .map((w) => requireAddress(w, `Approved wallet ${w}`)),
    ),
  ];
  return { agent, token, perPayment, perDay, wallets, expiry: BigInt(now + days * 86400) };
}

// ------------------------------------------------------------------ loading

async function lookUp() {
  if (!st.conn || st.conn.chainId !== st.net.chain.id) {
    st.vault = undefined;
    return;
  }
  const { client } = io();
  if (st.versions[st.net.factory] === undefined) st.versions[st.net.factory] = await factoryVersion(client, st.net.factory);
  if (st.launches[st.net.factory] === undefined) {
    st.launches[st.net.factory] = await factoryLaunch(client, st.net.factory, st.versions[st.net.factory]);
  }
  st.blobOk = st.key ? await checkBlob(client, st.key, st.net.chain.id) : false;
  if (!st.vaultAddr) {
    st.vaultAddr = await vaultOf(client, st.net, st.conn.account);
    st.createdBlock = undefined;
    st.olderVault = st.vaultAddr ? undefined : await olderVaultOf(client, st.net, st.conn.account);
  }
  if (!st.vaultAddr) {
    st.vault = undefined;
    return;
  }
  if (st.createdBlock === undefined) {
    const origin = await findVaultOrigin(client, st.net, st.vaultAddr);
    if (!origin) {
      const a = st.vaultAddr;
      st.vaultAddr = undefined;
      throw new Error(`${a} wasn't made by AssetClaw's vault factory on ${st.net.name}.`);
    }
    st.createdBlock = origin.block;
    st.vaultIsOlder = origin.older;
  }
  st.vault = await loadVault(client, st.vaultAddr, st.createdBlock, savedTokens(), st.net.calls ?? []);
  st.listRoot = undefined;
  if (st.net.chain.id === 56) {
    try {
      st.listRoot = (await client.readContract({ address: st.vaultAddr, abi: vaultAbi, functionName: "privateRecipientsRoot" })) as Hex;
    } catch {
      st.listRoot = undefined;
    }
  }
}

async function run(label: string, fn: () => Promise<void>) {
  if (st.busy) return;
  st.busy = label;
  render();
  try {
    await fn();
  } catch (e) {
    notice("err", friendly(e));
  }
  try {
    await lookUp();
  } catch (e) {
    notice("err", friendly(e));
  }
  st.busy = undefined;
  render();
}

// ------------------------------------------------------------------ actions

type Handler = (form: FormData, arg: string) => Promise<void>;

const actions: Record<string, [string, Handler]> = {
  connect: [
    "Connecting your wallet…",
    async () => {
      st.conn = await connect();
      if (st.conn.chainId !== st.net.chain.id) await switchTo(st.conn, st.net);
      watchWallet();
    },
  ],
  "switch-network": [
    "Asking your wallet to switch network…",
    async () => {
      if (st.conn) await switchTo(st.conn, st.net);
    },
  ],
  refresh: ["Reading the vault…", async () => {}],

  "new-key": [
    "Making your post-quantum key…",
    async (f) => {
      const pw = String(f.get("password") ?? "");
      if (pw !== String(f.get("password2") ?? "")) throw new Error("The two passwords don't match.");
      if (localStorage.getItem(BACKUP_STORE) && !f.get("replace"))
        throw new Error("This browser already holds a key. Tick the box to replace it, once its backup file is safe.");
      const seed = newSeed();
      const backup = await encryptSeed(seed, pw);
      st.key = openKey(seed, backup);
      st.saved = undefined;
      storeBackup(backup);
      notice("ok", `Key made. Next, put it on ${st.net.name}, then save the backup file.`);
    },
  ],
  unlock: [
    "Opening your key…",
    async (f) => {
      const text = localStorage.getItem(BACKUP_STORE);
      if (!text) throw new Error("No key is saved in this browser.");
      const { seed, backup } = await decryptSeed(text, String(f.get("password") ?? ""));
      st.key = openKey(seed, backup);
      st.saved = undefined;
    },
  ],
  "load-backup": [
    "Opening the backup…",
    async (f) => {
      const file = f.get("file");
      let text = String(f.get("text") ?? "").trim();
      if (file instanceof File && file.size > 0) {
        if (file.size > 100_000) throw new Error("That file is too big to be a key backup.");
        text = await file.text();
      }
      if (!text) throw new Error("Pick the backup file, or paste its text.");
      const { seed, backup } = await decryptSeed(text, String(f.get("password") ?? ""));
      st.key = openKey(seed, backup);
      st.saved = backupJson(backup);
      storeBackup(backup);
      notice("ok", "Key opened from the backup.");
    },
  ],
  "close-key": [
    "Closing the key…",
    async () => {
      st.key = undefined;
      st.saved = undefined;
    },
  ],
  "deploy-blob": [
    "Putting your key on the network. Confirm in your wallet; this one transaction is large…",
    async () => {
      const key = needKey();
      const { client, wallet } = io();
      const blob = await deployBlob(client, wallet, key);
      key.backup = withAddresses(key.backup, st.net.chain.id, { blob });
      storeBackup(key.backup);
      notice("ok", `Your key is on ${st.net.name}. Save the backup file now: it names this key's address.`);
    },
  ],
  "download-backup": [
    "Saving the backup…",
    async () => {
      const key = needKey();
      const text = backupJson(key.backup);
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([text], { type: "application/json" }));
      a.download = `assetclaw-key-backup-${key.backup.publicKeyHash.slice(2, 10)}.json`;
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
      st.saved = text;
      notice("ok", "Backup file saved. Keep it and its password somewhere other than this phone too.");
    },
  ],
  "copy-backup": [
    "Copying the backup…",
    async () => {
      const text = backupJson(needKey().backup);
      await navigator.clipboard.writeText(text);
      st.saved = text;
      notice("ok", "Backup copied. Paste it somewhere safe, such as a note only you can open.");
    },
  ],

  "create-vault": [
    "Creating your vault. Confirm in your wallet…",
    async (f) => {
      const key = needKey();
      const { client, wallet } = io();
      const vk = vaultKeyOn(key, st.net.chain.id);
      if (!vk || !(await checkBlob(client, key, st.net.chain.id))) throw new Error("Put your key on this network first.");
      if (!backupSaved()) throw new Error("Save the backup file first.");
      const account = st.conn!.account;
      const withdrawTo = f.get("withdrawTo") ? requireAddress(f.get("withdrawTo"), "The payout address") : account;
      const g = String(f.get("guardian") ?? "").trim();
      const guardian = g ? requireAddress(g, "The guardian") : ("0x0000000000000000000000000000000000000000" as Address);
      let setup: Hex[] | undefined;
      let firstToken: Address | undefined;
      const calls = f.getAll("call").map((i) => st.net.calls?.[Number(i)]).filter((c) => !!c);
      if (!String(f.get("agent") ?? "").trim() && (st.versions[st.net.factory] ?? 1n) >= 2n && !f.get("noAgent"))
        throw new Error(
          "You haven't given an agent its first budget. Fill it in now, because adding an agent after the vault is created waits 48 hours. To create the vault without one, tick the box above Create vault.",
        );
      if (String(f.get("agent") ?? "").trim() || calls.length) {
        if ((st.versions[st.net.factory] ?? 1n) < 2n)
          throw new Error(`${st.net.name}'s vault factory is an older one that can't take a first budget. Leave the agent blank.`);
        // Factories from VERSION 4 also turn on the refund check in the same step, so the
        // bridge is never allowed without it.
        const refundChecks = (st.versions[st.net.factory] ?? 1n) >= 4n;
        setup = calls.flatMap((c) => [
          encodeAction("setCallAllowed", [c.target, c.selector, true]),
          ...(refundChecks && c.refundArgument
            ? [encodeAction("setRefundArgument", [c.target, c.selector, c.refundArgument])]
            : []),
        ]);
        if (String(f.get("agent") ?? "").trim()) {
          const now = Number((await client.getBlock()).timestamp);
          const b = await readBudgetForm(f, client, now);
          setup = [
            encodeAction("setAgent", [b.agent, b.expiry]),
            encodeAction("setTokenLimit", [b.agent, b.token, b.perPayment, b.perDay]),
            ...b.wallets.map((w) => encodeAction("setRecipientAllowed", [w, true])),
            ...setup,
          ];
          // The private payout list's fingerprint, for agents that pay through Hinkal on BNB Chain.
          const fp = readFingerprint(f.get("listRoot"));
          if (fp) setup.push(encodeAction("setPrivateRecipientsRoot", [fp]));
          firstToken = b.token;
        }
      }
      const { request } = setup
        ? await client.simulateContract({
            account,
            address: st.net.factory,
            abi: factoryAbi,
            functionName: "createVaultWithSetup",
            args: [vk.keyHash, withdrawTo, guardian, setup],
          })
        : await client.simulateContract({
            account,
            address: st.net.factory,
            abi: factoryAbi,
            functionName: "createVault",
            args: [vk.keyHash, withdrawTo, guardian],
          });
      const hash = await wallet.writeContract(request as never);
      await client.waitForTransactionReceipt({ hash });
      st.vaultAddr = await vaultOf(client, st.net, account);
      st.createdBlock = undefined;
      if (st.vaultAddr) {
        key.backup = withAddresses(key.backup, st.net.chain.id, { vault: st.vaultAddr });
        storeBackup(key.backup);
      }
      if (st.vaultAddr && firstToken) saveToken(firstToken);
      const ready = [firstToken ? "the agent's budget" : "", ...calls.map((c) => c.name)].filter(Boolean);
      notice(
        "ok",
        ready.length
          ? `Vault created, and ${ready.join(" and ")} ${ready.length > 1 ? "work" : "works"} now. Save the backup file again: it now names your vault.`
          : "Vault created. Save the backup file again: it now names your vault.",
        hash,
      );
    },
  ],
  "open-vault": [
    "Opening the vault…",
    async (f) => {
      st.vaultAddr = requireAddress(f.get("vault"), "The vault address");
      st.createdBlock = undefined;
    },
  ],
  "open-older": [
    "Opening your older vault…",
    async () => {
      st.vaultAddr = st.olderVault;
      st.createdBlock = undefined;
    },
  ],
  "my-vault": [
    "Reading your vault…",
    async () => {
      st.vaultAddr = undefined;
      st.createdBlock = undefined;
    },
  ],

  deposit: [
    "Sending tokens to the vault. Confirm in your wallet…",
    async (f) => {
      const vault = needVault();
      const { client, wallet } = io();
      const token = requireAddress(f.get("token"), "The token");
      const t = await tokenInfo(client, token, vault.address);
      const value = parseUnits(String(f.get("amount") ?? "").trim(), t.decimals);
      if (value <= 0n) throw new Error("Enter an amount above zero.");
      const symbols = Object.fromEntries(Object.values(vault.tokens).map((x) => [x.address, x.symbol]));
      const problem = launchDepositProblem(vault.launch, token, value, t.decimals, symbols);
      if (problem) throw new Error(problem);
      const { request } = await client.simulateContract({
        account: st.conn!.account,
        address: token,
        abi: erc20Abi,
        functionName: "transfer",
        args: [vault.address, value],
      });
      const hash = await wallet.writeContract(request);
      await client.waitForTransactionReceipt({ hash });
      saveToken(token);
      notice("ok", `Sent ${f.get("amount")} ${t.symbol} to the vault.`, hash);
    },
  ],
  "get-test-usd": [
    "Getting 100 test tUSD. Confirm in your wallet…",
    async () => {
      const token = st.net.testToken;
      if (!token) throw new Error(`${st.net.name} has no test token.`);
      const { client, wallet } = io();
      const account = st.conn!.account;
      if (((await client.getCode({ address: token })) ?? "0x") === "0x") throw new Error(`The test token isn't on ${st.net.name}.`);
      const t = await tokenInfo(client, token, account);
      if (t.symbol !== "tUSD" || t.decimals !== 6) throw new Error("That address isn't the test token, so nothing was sent.");
      const { request } = await client.simulateContract({
        account,
        address: token,
        abi: testUsdAbi,
        functionName: "mint",
        args: [account, TEST_USD_GIFT],
      });
      const hash = await wallet.writeContract(request);
      await client.waitForTransactionReceipt({ hash });
      const after = await tokenInfo(client, token, account);
      notice("ok", `Got 100 test tUSD. Your wallet now holds ${formatUnits(after.balance, 6)} tUSD.`, hash);
    },
  ],
  "add-token": [
    "Adding the token…",
    async (f) => {
      saveToken(requireAddress(f.get("token"), "The token"));
    },
  ],
  pause: [
    "Pausing all agent spending. Confirm in your wallet…",
    async () => {
      const vault = needVault();
      const { client, wallet } = io();
      const { request } = await client.simulateContract({
        account: st.conn!.account,
        address: vault.address,
        abi: vaultAbi,
        functionName: "pause",
      });
      const hash = await wallet.writeContract(request);
      await client.waitForTransactionReceipt({ hash });
      notice("ok", "Paused. No agent can spend until you unpause.", hash);
    },
  ],
  unpause: [
    "Unpausing. Confirm in your wallet…",
    async () => {
      const r = await ownerAct("unpause", []);
      notice("ok", "Unpaused. Agents can spend again within their limits.", r.hash);
    },
  ],
  withdraw: [
    "Withdrawing. Confirm in your wallet…",
    async (f) => {
      const vault = needVault();
      const token = requireAddress(f.get("token"), "The token");
      const t = vault.tokens[token];
      if (!t) throw new Error("Pick a token the vault holds.");
      const value = parseUnits(String(f.get("amount") ?? "").trim(), t.decimals);
      if (value <= 0n) throw new Error("Enter an amount above zero.");
      const r = await ownerAct("withdraw", [token, value]);
      notice("ok", `Withdrew ${f.get("amount")} ${t.symbol} to ${short(vault.withdrawTo)}.`, r.hash);
    },
  ],
  "set-list-root": [
    "Setting the private payout list fingerprint. Confirm in your wallet…",
    async (f) => {
      const fp = readFingerprint(f.get("listRoot"));
      if (!fp) throw new Error("Paste the fingerprint first.");
      const r = await ownerAct("setPrivateRecipientsRoot", [fp]);
      notice("ok", r.queued ? `Fingerprint saved. It waits 48 hours, then you run it from "Changes waiting".` : "Fingerprint set.");
    },
  ],
  "add-agent": [
    "Saving the agent's budget. Your wallet asks once for each change…",
    async (f) => {
      const vault = needVault();
      const { client } = io();
      const { agent, token, perPayment, perDay, wallets, expiry } = await readBudgetForm(f, client, vault.now);

      const steps: { what: string; name: Parameters<typeof encodeAction>[0]; args: readonly unknown[] }[] = [];
      const existing = vault.agents.find((a) => a.address === agent);
      if (agentNeedsSet(existing, expiry)) steps.push({ what: "add the agent", name: "setAgent", args: [agent, expiry] });
      steps.push({ what: "set its limits", name: "setTokenLimit", args: [agent, token, perPayment, perDay] });
      for (const w of wallets)
        if (!vault.recipients.includes(w))
          steps.push({ what: `approve wallet ${short(w)}`, name: "setRecipientAllowed", args: [w, true] });
      const fp = readFingerprint(f.get("listRoot"));
      if (fp) steps.push({ what: "set the private payout list fingerprint", name: "setPrivateRecipientsRoot", args: [fp] });

      let waiting = 0;
      for (const [i, s] of steps.entries()) {
        st.busy = `Change ${i + 1} of ${steps.length}: ${s.what}. Confirm in your wallet…`;
        render();
        const r = await ownerAct(s.name, s.args);
        if (r.queued) waiting++;
      }
      saveToken(token);
      notice(
        "ok",
        waiting
          ? `Saved ${steps.length} changes. ${waiting} of them wait 48 hours, then you run them from "Changes waiting".`
          : `Saved ${steps.length} changes. They took effect at once.`,
      );
    },
  ],
  "revoke-now": [
    "Revoking the agent. Confirm in your wallet…",
    async (_f, agent) => {
      const vault = needVault();
      const { client, wallet } = io();
      const { request } = await client.simulateContract({
        account: st.conn!.account,
        address: vault.address,
        abi: vaultAbi,
        functionName: "revokeAgentNow",
        args: [getAddress(agent)],
      });
      const hash = await wallet.writeContract(request);
      await client.waitForTransactionReceipt({ hash });
      // Older vaults (factory before VERSION 6) would still run a waiting extension or limit
      // raise for this agent after the revoke, so cancel those too.
      const back = queuedForAgent(vault.queued, agent);
      for (const [i, q] of back.entries()) {
        st.busy = `Cancelling waiting change ${i + 1} of ${back.length} for this agent: ${q.what}. Confirm in your wallet…`;
        render();
        const c = await client.simulateContract({
          account: st.conn!.account,
          address: vault.address,
          abi: vaultAbi,
          functionName: "cancelQueued",
          args: [q.id],
        });
        await client.waitForTransactionReceipt({ hash: await wallet.writeContract(c.request) });
      }
      notice(
        "ok",
        back.length
          ? `Agent ${short(agent)} can't spend any more, and the ${back.length} waiting change${back.length > 1 ? "s" : ""} that would have given it access again ${back.length > 1 ? "were" : "was"} cancelled.`
          : `Agent ${short(agent)} can't spend any more.`,
        hash,
      );
    },
  ],
  "allow-call": [
    "Allowing the contract. Confirm in your wallet…",
    async (_f, i) => {
      const c = st.net.calls?.[Number(i)];
      if (!c) throw new Error("This page doesn't know that contract on this network.");
      const r = await ownerAct("setCallAllowed", [c.target, c.selector, true]);
      notice(
        "ok",
        r.queued
          ? `Allowing ${c.name} waits 48 hours. Then you run it from "Changes waiting".`
          : `Agents can use ${c.name} now.`,
        r.hash,
      );
    },
  ],
  "check-refund": [
    "Turning on the refund check. Confirm in your wallet…",
    async (_f, arg) => {
      const [target, selector] = arg.split("|");
      const k = knownCall(st.net.calls, target, selector);
      if (!k?.refundArgument) throw new Error("This page doesn't know which argument names the refund for that contract.");
      const r = await ownerAct("setRefundArgument", [k.target, k.selector, k.refundArgument]);
      notice("ok", `${k.name} can now refund only this vault or your wallet.`, r.hash);
    },
  ],
  "remove-call": [
    "Stopping agents using the contract. Confirm in your wallet…",
    async (_f, arg) => {
      const [target, selector] = arg.split("|");
      const r = await ownerAct("setCallAllowed", [getAddress(target), selector as Hex, false]);
      const k = knownCall(st.net.calls, target, selector);
      notice("ok", `Agents can no longer use ${k ? k.name : `contract ${short(target)}`}.`, r.hash);
    },
  ],
  "remove-wallet": [
    "Removing the wallet. Confirm in your wallet…",
    async (_f, w) => {
      const r = await ownerAct("setRecipientAllowed", [getAddress(w), false]);
      notice("ok", `Agents can no longer pay ${short(w)}.`, r.hash);
    },
  ],
  execute: [
    "Running the change. Confirm in your wallet…",
    async (_f, id) => {
      const vault = needVault();
      const q = vault.queued.find((x) => x.id === id);
      if (!q) throw new Error("That change isn't waiting any more.");
      const { client, wallet } = io();
      const hash = await executeQueued(client, wallet, vault.address, q);
      notice("ok", `Done: ${q.what}.`, hash);
    },
  ],
  "execute-all": [
    "Running the ready changes…",
    async () => {
      const vault = needVault();
      const { client, wallet } = io();
      const ready = vault.queued.filter((q) => q.eta <= vault.now);
      for (const [i, q] of ready.entries()) {
        st.busy = `Change ${i + 1} of ${ready.length}: ${q.what}. Confirm in your wallet…`;
        render();
        await executeQueued(client, wallet, vault.address, q);
      }
      notice("ok", `Ran ${ready.length} changes.`);
    },
  ],
  "cancel-queued": [
    "Cancelling the change. Confirm in your wallet…",
    async (_f, id) => {
      const vault = needVault();
      const { client, wallet } = io();
      const { request } = await client.simulateContract({
        account: st.conn!.account,
        address: vault.address,
        abi: vaultAbi,
        functionName: "cancelQueued",
        args: [id as Hex],
      });
      const hash = await wallet.writeContract(request);
      await client.waitForTransactionReceipt({ hash });
      notice("ok", "Change cancelled.", hash);
    },
  ],
  "set-guardian": [
    "Changing the guardian. Confirm in your wallet…",
    async (f) => {
      const g = String(f.get("guardian") ?? "").trim();
      const r = await ownerAct("setGuardian", [g ? requireAddress(g, "The guardian") : "0x0000000000000000000000000000000000000000"]);
      notice("ok", "The guardian change waits 48 hours, then you run it.", r.hash);
    },
  ],
  "set-withdraw-to": [
    "Changing the payout address. Confirm in your wallet…",
    async (f) => {
      const r = await ownerAct("setWithdrawTo", [requireAddress(f.get("withdrawTo"), "The payout address")]);
      notice("ok", "The payout address change waits 48 hours, then you run it.", r.hash);
    },
  ],

  "start-key-recovery": [
    "Starting to replace the vault's key. Confirm in your wallet…",
    async () => {
      const vault = needVault();
      const key = needKey();
      const { client, wallet } = io();
      const vk = vaultKeyOn(key, st.net.chain.id);
      if (!vk || !(await checkBlob(client, key, st.net.chain.id))) throw new Error("Put the new key on this network first.");
      if (vk.keyHash === vault.pqKeyHash) throw new Error("This is already the vault's key.");
      if (!backupSaved()) throw new Error("Save the new key's backup file first.");
      const { request } = await client.simulateContract({
        account: st.conn!.account,
        address: vault.address,
        abi: vaultAbi,
        functionName: "startPqKeyRecovery",
        args: [vk.keyHash],
      });
      const hash = await wallet.writeContract(request);
      await client.waitForTransactionReceipt({ hash });
      key.backup = withAddresses(key.backup, st.net.chain.id, { vault: vault.address });
      storeBackup(key.backup);
      notice("ok", "Key replacement started. It finishes after 14 days. Save the new backup file again.", hash);
    },
  ],
  "start-wallet-recovery": [
    "Moving the vault to this wallet. Confirm in your wallet…",
    async (f) => {
      const key = needKey();
      const { client, wallet } = io();
      const vault = requireAddress(f.get("vault"), "The vault address");
      const vk = vaultKeyOn(key, st.net.chain.id);
      if (!vk) throw new Error(`Your backup names no key address on ${st.net.name}.`);
      const onChain = await client.readContract({ address: vault, abi: vaultAbi, functionName: "pqKeyHash" });
      if (onChain !== vk.keyHash) throw new Error("This key doesn't own that vault.");
      const account = st.conn!.account;
      const sig = await signWalletRecovery(client, key, vault, account);
      const { request } = await client.simulateContract({
        account,
        address: vault,
        abi: vaultAbi,
        functionName: "startWalletRecovery",
        args: [account, vk.vaultKey, sig],
      });
      const hash = await wallet.writeContract(request);
      await client.waitForTransactionReceipt({ hash });
      st.vaultAddr = vault;
      st.createdBlock = undefined;
      notice("ok", "Wallet recovery started. This wallet becomes the owner after 14 days.", hash);
    },
  ],
  "cancel-recovery": [
    "Cancelling the recovery. Confirm in your wallet…",
    async () => {
      const vault = needVault();
      const { client, wallet } = io();
      const { request } = await client.simulateContract({
        account: st.conn!.account,
        address: vault.address,
        abi: vaultAbi,
        functionName: "cancelRecovery",
      });
      const hash = await wallet.writeContract(request);
      await client.waitForTransactionReceipt({ hash });
      notice("ok", "Recovery cancelled.", hash);
    },
  ],
  "cancel-recovery-pq": [
    "Cancelling the recovery with your key. Confirm in your wallet…",
    async () => {
      const vault = needVault();
      const key = needKey();
      const { client, wallet } = io();
      const vk = vaultKeyOn(key, st.net.chain.id);
      if (!vk || vk.keyHash !== vault.pqKeyHash) throw new Error("The key open on this page isn't this vault's key.");
      const sig = await signCancelRecovery(client, key, vault.address);
      const { request } = await client.simulateContract({
        account: st.conn!.account,
        address: vault.address,
        abi: vaultAbi,
        functionName: "cancelRecoveryWithPq",
        args: [vk.vaultKey, sig],
      });
      const hash = await wallet.writeContract(request);
      await client.waitForTransactionReceipt({ hash });
      notice("ok", "Recovery cancelled with your key.", hash);
    },
  ],
  "finish-recovery": [
    "Finishing the recovery. Confirm in your wallet…",
    async () => {
      const vault = needVault();
      const { client, wallet } = io();
      const { request } = await client.simulateContract({
        account: st.conn!.account,
        address: vault.address,
        abi: vaultAbi,
        functionName: "finishRecovery",
      });
      const hash = await wallet.writeContract(request);
      await client.waitForTransactionReceipt({ hash });
      st.vaultAddr = vault.address;
      notice("ok", "Recovery finished.", hash);
    },
  ],
};

let watching = false;
function watchWallet() {
  const p = st.conn?.provider as unknown as { on?: (e: string, f: (x: unknown) => void) => void } | undefined;
  if (watching || !p?.on) return;
  watching = true;
  p.on("accountsChanged", (accs) => {
    const a = (accs as string[])[0];
    if (!a || !st.conn) {
      st.conn = undefined;
      render();
      return;
    }
    st.conn.account = getAddress(a);
    st.vaultAddr = undefined;
    st.createdBlock = undefined;
    run("Reading your vault…", async () => {});
  });
  p.on("chainChanged", (id) => {
    if (!st.conn) return;
    st.conn.chainId = Number(id);
    const n = nets.find((x) => x.chain.id === st.conn!.chainId);
    if (n && n !== st.net) {
      st.net = n;
      st.vaultAddr = undefined;
      st.createdBlock = undefined;
    }
    run("Reading the network…", async () => {});
  });
}

// ------------------------------------------------------------------ rendering

function btn(action: string, label: string, opts: { arg?: string; cls?: string; disabled?: boolean } = {}) {
  return `<button type="button" data-action="${esc(action)}"${opts.arg ? ` data-arg="${esc(opts.arg)}"` : ""} class="${
    opts.cls ?? ""
  }"${opts.disabled || st.busy ? " disabled" : ""}>${esc(label)}</button>`;
}

function submit(label: string, cls = "primary") {
  return `<button type="submit" class="${cls}"${st.busy ? " disabled" : ""}>${esc(label)}</button>`;
}

/** A token's name for people: tUSD on the test networks, the launch tokens' names on real ones. */
function tokenName(t: string) {
  if (t === st.net.testToken) return "tUSD (test token)";
  return st.net.tokenNames?.[t as `0x${string}`] ?? short(t);
}

function launchCapText() {
  const fl = st.launches[st.net.factory];
  return fl && fl.cap > 0n ? `${dollars(fl.cap)} in ${fl.tokens.map(tokenName).join(", ")}` : "its launch cap";
}

/** Lets a token box offer this network's named tokens, so nobody has to type an address. */
function tokenListAttr() {
  return st.net.tokenNames ? ' list="known-tokens"' : "";
}

function tokenList() {
  const n = st.net.tokenNames;
  if (!n) return "";
  const opts = Object.entries(n)
    .map(([a, name]) => `<option value="${esc(a)}">${esc(name)}</option>`)
    .join("");
  return `<datalist id="known-tokens">${opts}</datalist><p class="muted">Tap the box to pick ${esc(Object.values(n).join(" or "))}.</p>`;
}

function networkCard() {
  const opts = nets
    .map((n) => `<option value="${esc(n.id)}"${n === st.net ? " selected" : ""}>${esc(n.name)}${n.mainnet ? " (real money)" : ""}</option>`)
    .join("");
  const realNote = st.net.mainnet
    ? `<p class="warn">Real money on ${esc(st.net.name)}. The contracts haven't had an outside review yet, so vaults here have a launch cap that stops agents spending once a vault holds more than ${esc(launchCapText())}.</p>`
    : "";
  let wallet: string;
  if (!st.conn) {
    wallet = hasWallet()
      ? `<p class="muted">Connect the wallet that will own the vault.</p>${btn("connect", "Connect wallet", { cls: "primary" })}`
      : `<p class="warn">No wallet found in this browser. On a phone, open this page inside your wallet app's browser (for example MetaMask's Browser tab).</p>`;
  } else if (st.conn.chainId !== st.net.chain.id) {
    wallet = `<p>Wallet ${addr(st.conn.account)} is on another network.</p>${btn("switch-network", `Switch to ${st.net.name}`, { cls: "primary" })}`;
  } else {
    wallet = `<p>Wallet ${addr(st.conn.account)} on ${esc(st.net.name)}.</p><p class="muted">${esc(st.net.faucetHint)}</p>`;
    if (st.net.testToken)
      wallet += `<p class="muted">tUSD is a test token with no value, at ${addr(st.net.testToken)}. Get some to try the vault.</p>${btn("get-test-usd", "Get 100 test tUSD")}`;
  }
  return `<section class="card"><h2>Network and wallet</h2>
    <label for="net">Network</label><select id="net" data-change="network"${st.busy ? " disabled" : ""}>${opts}</select>
    ${realNote}${wallet}</section>`;
}

function keyCard() {
  const stored = localStorage.getItem(BACKUP_STORE);
  if (!st.key) {
    const unlock = stored
      ? `<form data-action="unlock"><p>This browser holds your encrypted key.</p>
          <label>Password</label><input name="password" type="password" autocomplete="current-password" required />
          ${submit("Open key")}</form>`
      : "";
    return `<section class="card"><h2>Your post-quantum key</h2>
      <p class="muted">Every change to your vault needs your wallet and this second key, which quantum computers can't break. It is made here, in this browser, and only an encrypted backup is ever saved.</p>
      ${unlock}
      <details${stored ? "" : " open"}><summary>Make a new key</summary>
        <form data-action="new-key">
          <label>Password for the backup (at least ${MIN_PASSWORD} characters)</label>
          <input name="password" type="password" autocomplete="new-password" minlength="${MIN_PASSWORD}" required />
          <label>Same password again</label>
          <input name="password2" type="password" autocomplete="new-password" minlength="${MIN_PASSWORD}" required />
          ${stored ? `<label><input type="checkbox" name="replace" style="width:auto" /> Replace the key saved in this browser. Its backup file is safe.</label>` : ""}
          ${submit("Make key")}
        </form></details>
      <details><summary>Open a key from its backup file</summary>
        <form data-action="load-backup">
          <label>Backup file</label><input name="file" type="file" accept="application/json,.json" />
          <label>Or paste the backup text</label><textarea name="text"></textarea>
          <label>Password</label><input name="password" type="password" autocomplete="current-password" required />
          ${submit("Open key")}
        </form></details></section>`;
  }
  const key = st.key;
  const blob = blobOn(key, st.net.chain.id);
  const onNet = st.conn
    ? blob && st.blobOk
      ? `<p class="ok">Your key is on ${esc(st.net.name)} at ${addr(blob)}.</p>`
      : `<p class="warn">Your key isn't on ${esc(st.net.name)} yet. Putting it there is one large transaction (about 13 million gas, paid in ${st.net.mainnet ? "" : "test "}${esc(st.net.chain.nativeCurrency.symbol)}).</p>${btn("deploy-blob", `Put key on ${st.net.name}`, { cls: "primary" })}`
    : "";
  const saved = backupSaved()
    ? `<p class="ok">Backup saved.</p>`
    : `<p class="warn">Save the backup file now. Without it and its password, a lost phone means a lost key.</p>`;
  return `<section class="card"><h2>Your post-quantum key</h2>
    <p>Key <span class="mono">${esc(key.backup.publicKeyHash.slice(0, 10))}…</span> is open on this page.</p>
    ${onNet}${saved}
    ${btn("download-backup", "Download backup file", { cls: backupSaved() ? "" : "primary" })}
    ${btn("copy-backup", "Copy backup text")}
    ${btn("close-key", "Close key")}</section>`;
}

/** Tick boxes on the create form for the contracts this network's page knows. */
function callTicks() {
  const calls = st.net.calls ?? [];
  if (!calls.length) return "";
  return `<p class="muted">Contracts agents may call. The vault approves exactly what each call takes, inside the agent's limits, then resets the approval.</p>${calls
    .map(
      (c, i) =>
        `<label class="tick"><input type="checkbox" name="call" value="${i}" /> Let agents use ${esc(c.name)}</label><div class="muted">${esc(c.what)} Ticking it now saves a 48-hour wait later.</div>`,
    )
    .join("")}`;
}

/** What agents may call through the vault, and buttons to allow the contracts this page knows. */
/** BNB Chain only: the fingerprint of the private payout list that agents pay through Hinkal. */
function listRootSection(canAct: boolean) {
  if (st.net.chain.id !== 56 || st.listRoot === undefined) return "";
  const set = !/^0x0+$/.test(st.listRoot);
  return `<h3>Private payout list</h3>
    ${
      set
        ? `<p>Fingerprint <span class="mono">${esc(st.listRoot)}</span></p>`
        : `<p class="warn">No fingerprint set yet, so agents can't make private payouts through Hinkal.</p>`
    }
    ${
      canAct
        ? `<details><summary>${set ? "Change" : "Set"} the fingerprint</summary><form data-action="set-list-root">
      <label>Private payout list fingerprint</label><input name="listRoot" placeholder="0x…" autocomplete="off" required />
      <p class="muted">Make it on the <a href="https://assetclaw-labs.github.io/bnb-private-payouts/#try">private payouts page</a>. Setting or changing it waits 48 hours, like other changes that let agents pay more wallets.</p>
      ${submit(set ? "Change fingerprint" : "Set fingerprint")}</form></details>`
        : ""
    }`;
}

function callsSection(v: VaultView, canAct: boolean) {
  const rows = v.calls
    .map((c) => {
      const k = knownCall(st.net.calls, c.target, c.selector);
      const label = k ? `${esc(k.name)} <span class="muted">${addr(c.target)}</span>` : `${addr(c.target)} <span class="muted">function ${esc(c.selector)}</span>`;
      // Vaults from factory VERSION 4 can check who a deposit names for a refund.
      let refund = "";
      if (k?.refundArgument && c.refundArgument !== undefined) {
        refund =
          c.refundArgument !== 0
            ? ` <span class="muted">Refunds go only to the vault or you.</span>`
            : ` ${btn("check-refund", "Check refunds", { arg: `${c.target}|${c.selector}`, disabled: !canAct })}`;
      }
      return `<li>${label}${refund} ${canAct ? btn("remove-call", "Remove", { arg: `${c.target}|${c.selector}` }) : ""}</li>`;
    })
    .join("");
  const offers = (st.net.calls ?? [])
    .map((c, i) => ({ c, i }))
    .filter(({ c }) => !v.calls.some((x) => knownCall([c], x.target, x.selector)))
    .map(({ c, i }) => {
      const action = encodeAction("setCallAllowed", [c.target, c.selector, true]).toLowerCase();
      const waiting = v.queued.some((q) => q.action.toLowerCase() === action);
      return waiting
        ? `<p class="muted">Allowing ${esc(c.name)} is in "Changes waiting".</p>`
        : `<p class="muted">${esc(c.what)} Allowing it waits 48 hours, like any change that lets agents do more.</p>${btn("allow-call", `Allow ${c.name}`, { arg: String(i), cls: "primary", disabled: !canAct })}`;
    })
    .join("");
  if (!rows && !offers) return "";
  return `<h3>Contracts agents may call</h3>
    ${rows ? `<ul class="list">${rows}</ul>` : `<p class="muted">Agents can call no contract yet.</p>`}
    ${offers}`;
}

function setupCard() {
  if (!st.conn || st.conn.chainId !== st.net.chain.id || st.vault) return "";
  const ready = st.key && st.blobOk && backupSaved();
  const why = !st.key
    ? "Make or open your post-quantum key first."
    : !st.blobOk
      ? `Put your key on ${st.net.name} first.`
      : !backupSaved()
        ? "Save the backup file first."
        : "";
  const recoverVault = st.key?.backup.vaults[String(st.net.chain.id)] ?? "";
  const fl = st.launches[st.net.factory];
  const capNote =
    fl && fl.cap > 0n
      ? `<p class="muted">Vaults here have a launch cap: agents can spend only while the vault holds at most ${esc(dollars(fl.cap))}, in ${esc(fl.tokens.map(tokenName).join(", "))}. You can always withdraw.</p>`
      : "";
  return `<section class="card"><h2>Create your vault</h2>
    <p class="muted">The vault holds the money your agents may spend. You own it with this wallet and your post-quantum key.</p>
    ${capNote}
    ${
      st.olderVault
        ? `<p class="warn">You also have a vault from AssetClaw's older vault factory, ${addr(st.olderVault)}. It works as before but has no refund check. To move to a new vault, open the old one, withdraw its money, then create a new vault here.</p>${btn("open-older", "Open my older vault")}`
        : ""
    }
    <form data-action="create-vault">
      <label>Where withdrawals go (blank: this wallet)</label><input name="withdrawTo" placeholder="0x…" autocomplete="off" />
      <label>Guardian (optional): a second wallet that can pause and cancel, never spend</label><input name="guardian" placeholder="0x…" autocomplete="off" />
      ${
        (st.versions[st.net.factory] ?? 1n) >= 2n
          ? `<details open><summary>Give an agent its first budget</summary>
      <p class="warn">Fill this in now. It works as soon as the vault is created, because the vault is still empty then. Adding an agent, a wallet or a higher limit after that waits 48 hours.</p>
      <label>Agent's wallet</label><input name="agent" placeholder="0x…" autocomplete="off" />
      <label>Days the agent may spend</label><input name="days" inputmode="numeric" value="30" />
      <label>Token it spends</label><input name="token" placeholder="0x…" autocomplete="off"${tokenListAttr()}${st.net.testToken ? ` value="${esc(st.net.testToken)}"` : ""} />${tokenList()}
      <div class="row"><div><label>Most per payment</label><input name="perPayment" inputmode="decimal" /></div>
      <div><label>Most per day</label><input name="perDay" inputmode="decimal" /></div></div>
      <label>Wallets it may pay (one per line)</label><textarea name="wallets" placeholder="0x…"></textarea>${
        st.net.chain.id === 56
          ? `<label>Private payout list fingerprint (for private payouts through Hinkal)</label><input name="listRoot" placeholder="0x…" autocomplete="off" />
      <p class="muted">Make it on the <a href="https://assetclaw-labs.github.io/bnb-private-payouts/#try">private payouts page</a>. Only this fingerprint goes on-chain, never the wallets on the list. Paste it now: setting it later waits 48 hours.</p>`
          : ""
      }${callTicks()}</details>
      <label class="tick"><input type="checkbox" name="noAgent" /> Create the vault without an agent for now. I know adding one later waits 48 hours.</label>`
          : ""
      }
      ${why ? `<p class="warn">${esc(why)}</p>` : ""}
      <button type="submit" class="primary"${ready && !st.busy ? "" : " disabled"}>Create vault</button>
    </form>
    <details><summary>Lost the wallet that owned your vault?</summary>
      <p class="muted">Open your key from its backup, connect your new wallet, then start moving the vault to it. It takes 14 days, and your old wallet or guardian can cancel in that time.</p>
      <form data-action="start-wallet-recovery">
        <label>Vault address</label><input name="vault" value="${esc(recoverVault)}" placeholder="0x…" autocomplete="off" required />
        ${submit("Move vault to this wallet", "")}
      </form></details>
    <details><summary>Look at another vault</summary>
      <form data-action="open-vault"><label>Vault address</label><input name="vault" placeholder="0x…" autocomplete="off" required />
      ${submit("Open", "")}</form></details></section>`;
}

function vaultCards() {
  const v = st.vault;
  if (!v || !st.conn) return "";
  const me = st.conn.account;
  const isOwner = me === v.owner;
  const isGuardian = me === v.guardian;
  const keyMatches = !!st.key && vaultKeyOn(st.key, st.net.chain.id)?.keyHash === v.pqKeyHash;
  const canAct = isOwner && keyMatches;
  const tokenOpts = Object.values(v.tokens)
    .map((t) => `<option value="${esc(t.address)}">${esc(t.symbol)} (${esc(short(t.address))})</option>`)
    .join("");
  const zero = "0x0000000000000000000000000000000000000000";
  const role = isOwner ? "You own this vault." : isGuardian ? "You are this vault's guardian." : "You are looking at this vault.";
  const actNote = isOwner && !keyMatches ? `<p class="warn">Open this vault's post-quantum key to change its settings.</p>` : "";

  const status = `<section class="card"><h2>Your vault</h2>
    <p>${addr(v.address)} ${v.paused ? `<span class="pill bad">Paused</span>` : `<span class="pill ok">Active</span>`}</p>
    <p class="muted">${esc(role)} Owner ${addr(v.owner)}. Withdrawals go to ${addr(v.withdrawTo)}. ${
      v.guardian === zero ? "No guardian." : `Guardian ${addr(v.guardian)}.`
    }</p>
    ${actNote}
    ${!v.paused && (isOwner || isGuardian) ? btn("pause", "Pause all agent spending", { cls: "danger" }) : ""}
    ${v.paused && isOwner ? btn("unpause", "Unpause", { disabled: !canAct }) : ""}
    ${btn("refresh", "Refresh")}
    ${
      st.vaultIsOlder
        ? `<p class="warn">This vault comes from AssetClaw's older vault factory, so it can't check who a bridge deposit refunds. It keeps working. To get the refund check, withdraw its money and create a new vault.</p>`
        : ""
    }
    ${st.vaultAddr && (!isOwner || st.vaultIsOlder) ? btn("my-vault", st.vaultIsOlder && isOwner ? "Create a new vault" : "Back to my vault") : ""}</section>`;

  const balances = Object.values(v.tokens);
  const launchNames = v.launch ? v.launch.tokens.map((x) => v.tokens[x]?.symbol ?? tokenName(x)).join(", ") : "";
  const launchNote = !v.launch
    ? ""
    : v.launch.held > v.launch.cap
      ? `<p class="warn">The vault holds ${esc(dollars(v.launch.held))}, over its ${esc(dollars(v.launch.cap))} launch cap, so agents can't spend. Withdraw the extra and they can spend again.</p>`
      : `<p class="muted">Launch cap: agents can spend while the vault holds up to ${esc(dollars(v.launch.cap))} in ${esc(launchNames)}. It holds ${esc(dollars(v.launch.held))} now.</p>`;
  const money = `<section class="card"><h2>Money in the vault</h2>
    ${launchNote}
    ${
      balances.length
        ? `<ul class="list">${balances.map((t) => `<li>${esc(amount(t.balance, t.address, v.tokens))} <span class="muted">${addr(t.address)}</span></li>`).join("")}</ul>`
        : `<p class="muted">No tokens yet.</p>`
    }
    <details><summary>Add money</summary><form data-action="deposit">
      <label>Token address</label><input name="token" placeholder="0x…" autocomplete="off" required${tokenListAttr()}${st.net.testToken ? ` value="${esc(st.net.testToken)}"` : ""} />${tokenList()}
      <label>Amount</label><input name="amount" inputmode="decimal" required />
      ${st.net.testToken ? `<p class="muted">Filled in with test tUSD. Change it to send another token.</p>` : ""}
      ${submit("Send to vault")}</form></details>
    ${
      canAct && balances.length
        ? `<details><summary>Withdraw</summary><form data-action="withdraw">
      <label>Token</label><select name="token">${tokenOpts}</select>
      <label>Amount</label><input name="amount" inputmode="decimal" required />
      <p class="muted">Goes to ${esc(short(v.withdrawTo))} at once.</p>
      ${submit("Withdraw")}</form></details>`
        : ""
    }
    <details><summary>Show another token's balance</summary><form data-action="add-token">
      <label>Token address</label><input name="token" placeholder="0x…" autocomplete="off" required />
      ${submit("Show", "")}</form></details></section>`;

  const agentRows = v.agents
    .map((a) => {
      const expired = a.expiry <= v.now;
      const state = !a.active ? `<span class="pill bad">Off</span>` : expired ? `<span class="pill bad">Expired</span>` : `<span class="pill ok">Can spend</span>`;
      const lims = a.limits
        .map(
          (l) =>
            `<div class="muted">${esc(amount(l.perPayment, l.token, v.tokens))} a payment, ${esc(amount(l.perDay, l.token, v.tokens))} a day; ${esc(amount(l.available, l.token, v.tokens))} left today</div>`,
        )
        .join("");
      return `<li>${addr(a.address)} ${state}${a.active ? ` <span class="muted">until ${esc(when(a.expiry))}</span>` : ""}${lims}
        ${a.active && isOwner ? btn("revoke-now", "Revoke now", { arg: a.address, cls: "danger" }) : ""}</li>`;
    })
    .join("");
  const agents = `<section class="card"><h2>Agents</h2>
    ${v.agents.length ? `<ul class="list">${agentRows}</ul>` : `<p class="muted">No agents yet.</p>`}
    <h3>Approved wallets</h3>
    ${
      v.recipients.length
        ? `<ul class="list">${v.recipients.map((r) => `<li>${addr(r)} ${canAct ? btn("remove-wallet", "Remove", { arg: r }) : ""}</li>`).join("")}</ul>`
        : `<p class="muted">Agents can pay no wallet yet.</p>`
    }
    ${callsSection(v, canAct)}
    ${listRootSection(canAct)}
    ${
      canAct
        ? `<details><summary>Add an agent or change its budget</summary><form data-action="add-agent">
      <label>Agent's wallet</label><input name="agent" placeholder="0x…" autocomplete="off" required />
      <label>Days the agent may spend</label><input name="days" inputmode="numeric" value="30" required />
      <label>Token it spends</label><input name="token" placeholder="0x…" autocomplete="off" list="vault-tokens" required />
      <datalist id="vault-tokens">${Object.values(v.tokens).map((t) => `<option value="${esc(t.address)}">${esc(t.symbol)}</option>`).join("")}</datalist>
      <div class="row"><div><label>Most per payment</label><input name="perPayment" inputmode="decimal" required /></div>
      <div><label>Most per day</label><input name="perDay" inputmode="decimal" required /></div></div>
      <label>Wallets it may pay (one per line)</label><textarea name="wallets" placeholder="0x…"></textarea>${
        st.net.chain.id === 56
          ? `<label>Private payout list fingerprint (optional, for private payouts through Hinkal)</label><input name="listRoot" placeholder="0x…" autocomplete="off" />
      <p class="muted">Make it on the <a href="https://assetclaw-labs.github.io/bnb-private-payouts/#try">private payouts page</a>. Only this fingerprint goes on-chain, never the wallets on the list.</p>`
          : ""
      }
      <p class="muted">New agents, higher limits and new wallets wait 48 hours before they work, so a stolen key can't drain the vault quickly. Lower limits work at once.</p>
      ${submit("Save budget")}</form></details>`
        : ""
    }</section>`;

  const qRows = v.queued
    .map((q) => {
      const ready = q.eta <= v.now;
      const stale = v.now > q.eta + 14 * 86400;
      return `<li>${esc(q.what)}<div class="muted">${
        stale ? "Too old to run; it waited more than 14 days after it became ready." : ready ? "Ready now." : `Ready ${esc(when(q.eta))}, ${esc(wait(q.eta - v.now))}.`
      }</div>
      ${ready && !stale ? btn("execute", "Run it", { arg: q.id, cls: "primary" }) : ""}
      ${isOwner || isGuardian ? btn("cancel-queued", "Cancel", { arg: q.id }) : ""}</li>`;
    })
    .join("");
  const readyCount = v.queued.filter((q) => q.eta <= v.now && v.now <= q.eta + 14 * 86400).length;
  const queued = `<section class="card"><h2>Changes waiting</h2>
    ${v.queued.length ? `<ul class="list">${qRows}</ul>` : `<p class="muted">Nothing is waiting.</p>`}
    ${readyCount > 1 ? btn("execute-all", `Run all ${readyCount} ready changes`, { cls: "primary" }) : ""}</section>`;

  const payRows = v.payments
    .map(
      (p) =>
        `<li>${esc(amount(p.amount, p.token, v.tokens))} to ${addr(p.to)}<div class="muted">${esc(when(p.time))} · agent ${esc(
          short(p.agent),
        )} · ${esc(p.kind)} · ${link("transaction", txLink(st.net, p.txHash))}</div></li>`,
    )
    .join("");
  const spending = `<section class="card"><h2>Recent spending</h2>
    ${v.payments.length ? `<ul class="list">${payRows}</ul>` : `<p class="muted">No agent has spent from this vault yet.</p>`}</section>`;

  const rec = v.recovery;
  const recoveryBody =
    rec.kind !== "none"
      ? `<p class="warn">A ${esc(rec.kind)} recovery is waiting. It can finish ${esc(when(rec.eta))} (${esc(wait(rec.eta - v.now))}).</p>
        <p class="muted">${
          rec.kind === "wallet" ? `It would make ${addr(`0x${rec.value.slice(26)}`)} the owner.` : "It would replace the vault's post-quantum key."
        } If you didn't start it, cancel it.</p>
        ${isOwner || isGuardian ? btn("cancel-recovery", "Cancel with this wallet", { cls: "danger" }) : ""}
        ${keyMatches ? btn("cancel-recovery-pq", "Cancel with my key", { cls: "danger" }) : ""}
        ${rec.eta <= v.now ? btn("finish-recovery", "Finish recovery", { cls: "primary" }) : ""}`
      : isOwner
        ? `<details><summary>Lost your post-quantum key?</summary>
          <p class="muted">Make a new key above, put it on ${esc(st.net.name)} and save its backup. Then start the switch here. It takes 14 days, and your old key or guardian can cancel in that time.</p>
          ${st.key && !keyMatches ? btn("start-key-recovery", "Replace the vault's key with the open key", { cls: "primary" }) : `<p class="muted">The open key ${keyMatches ? "is already this vault's key" : "is missing"}.</p>`}
          </details>`
        : "";
  const recovery = recoveryBody ? `<section class="card"><h2>Recovery</h2>${recoveryBody}</section>` : "";

  const settings = canAct
    ? `<section class="card"><h2>Settings</h2>
      <details><summary>Change the guardian</summary><form data-action="set-guardian">
        <label>New guardian (blank: none)</label><input name="guardian" placeholder="0x…" autocomplete="off" />
        ${submit("Change guardian", "")}</form></details>
      <details><summary>Change where withdrawals go</summary><form data-action="set-withdraw-to">
        <label>New payout address</label><input name="withdrawTo" placeholder="0x…" autocomplete="off" required />
        ${submit("Change payout address", "")}</form></details>
      <p class="muted">Both changes wait 48 hours.</p></section>`
    : "";

  return status + money + agents + queued + spending + recovery + settings;
}

function render() {
  // Keep what was typed (never passwords or files) across the re-render.
  const kept = new Map<string, string>();
  app.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("form input[name], form textarea[name]").forEach((el) => {
    if (el.type === "password" || el.type === "file" || el.type === "checkbox") return;
    if (el.value === el.defaultValue) return; // untouched: let the new page fill it
    kept.set(`${el.form?.dataset.action}:${el.name}`, el.value);
  });

  const busy = st.busy ? `<div class="busy" role="status">${esc(st.busy)}</div>` : "";
  const notices = st.notices
    .map(
      (n, i) =>
        `<div class="notice ${n.kind}" role="${n.kind === "err" ? "alert" : "status"}">${esc(n.text)} ${
          n.link ? link("See the transaction", n.link) : ""
        } <button type="button" data-action="dismiss" data-arg="${i}" style="margin:0 0 0 6px;padding:2px 8px">×</button></div>`,
    )
    .join("");
  app.innerHTML = busy + notices + networkCard() + keyCard() + setupCard() + vaultCards();

  app.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("form input[name], form textarea[name]").forEach((el) => {
    const v = kept.get(`${el.form?.dataset.action}:${el.name}`);
    if (v !== undefined) el.value = v;
  });
}

app.addEventListener("submit", (e) => {
  const form = e.target as HTMLFormElement;
  const name = form.dataset.action;
  if (!name || !actions[name]) return;
  e.preventDefault();
  const data = new FormData(form);
  const [label, fn] = actions[name];
  run(label, () => fn(data, ""));
  form.querySelectorAll<HTMLInputElement>("input[type=password]").forEach((p) => (p.value = ""));
});

app.addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-action]");
  if (!b || b.type === "submit") return;
  const name = b.dataset.action!;
  if (name === "dismiss") {
    st.notices.splice(Number(b.dataset.arg), 1);
    render();
    return;
  }
  if (!actions[name]) return;
  if (name === "revoke-now" && !confirm("Stop this agent from spending, starting now?")) return;
  const [label, fn] = actions[name];
  run(label, () => fn(new FormData(), b.dataset.arg ?? ""));
});

app.addEventListener("change", (e) => {
  const sel = e.target as HTMLSelectElement;
  if (sel.dataset.change !== "network") return;
  const n = nets.find((x) => x.id === sel.value);
  if (!n) return;
  st.net = n;
  st.vaultAddr = undefined;
  st.createdBlock = undefined;
  st.vault = undefined;
  run("Switching network…", async () => {
    if (st.conn) await switchTo(st.conn, st.net);
  });
});

render();
