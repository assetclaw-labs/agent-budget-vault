// The key backup: the right password gives the same key back, anything else is refused.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { keccak256 } from "viem";
import { decryptSeed, encryptSeed, parseBackup, withAddresses } from "../src/lib/backup.ts";
import { blobOn, newSeed, openKey, vaultKeyOn } from "../src/lib/key.ts";
import { agentNeedsSet, describeAction, waitText } from "../src/lib/vault.ts";
import { encodeAction } from "../../agent/src/owner.ts";
import { evmVaultKey, isDegenerateKey } from "../../agent/src/pqblob.ts";

const PW = "correct horse battery";
const BLOB = "0x1111111111111111111111111111111111111111";
const VAULT = "0x2222222222222222222222222222222222222222";

describe("key backup", () => {
  it("gives back the same seed with the right password", async () => {
    const seed = newSeed();
    const b = await encryptSeed(seed, PW, { "421614": BLOB });
    const text = JSON.stringify(b);
    assert.ok(!text.includes(Buffer.from(seed).toString("hex")), "the seed must not appear in the file");
    const { seed: back, backup } = await decryptSeed(text, PW);
    assert.deepEqual(back, seed);
    assert.equal(backup.publicKeyHash, keccak256(ml_dsa44.keygen(seed).publicKey));
    assert.equal(backup.blobs["421614"], BLOB);
    assert.deepEqual(backup.vaults, {});
  });

  it("refuses a wrong password", async () => {
    const b = await encryptSeed(newSeed(), PW);
    await assert.rejects(decryptSeed(JSON.stringify(b), `${PW}!`), /Wrong password/);
  });

  it("refuses a short password", async () => {
    await assert.rejects(encryptSeed(newSeed(), "short"), /at least 12/);
  });

  it("refuses a changed file", async () => {
    const b = await encryptSeed(newSeed(), PW);
    const flipped = { ...b, cipher: { ...b.cipher, data: `${b.cipher.data.slice(0, -2)}${b.cipher.data.endsWith("00") ? "01" : "00"}` } };
    await assert.rejects(decryptSeed(JSON.stringify(flipped), PW), /Wrong password, or the file was changed/);
    const otherKey = { ...b, publicKeyHash: keccak256("0x01") };
    await assert.rejects(decryptSeed(JSON.stringify(otherKey), PW), /doesn't match/);
  });

  it("refuses files that aren't backups, and absurd scrypt settings", async () => {
    assert.throws(() => parseBackup("not json"), /isn't a key backup/);
    assert.throws(() => parseBackup("{}"), /isn't a key backup file this page can read/);
    const b = await encryptSeed(newSeed(), PW);
    assert.throws(() => parseBackup(JSON.stringify({ ...b, kdf: { ...b.kdf, N: 2 ** 30 } })), /can't read|can read/);
    assert.throws(() => parseBackup(JSON.stringify({ ...b, blobs: { x: BLOB } })), /can read/);
    assert.throws(() => parseBackup(JSON.stringify({ ...b, vaults: { "1": "0x12" } })), /can read/);
  });

  it("adds blob and vault addresses without touching the encrypted seed", async () => {
    const seed = newSeed();
    const b = await encryptSeed(seed, PW);
    const b2 = withAddresses(withAddresses(b, 421614, { blob: BLOB }), 421614, { vault: VAULT });
    assert.deepEqual(b2.cipher, b.cipher);
    assert.equal(b2.blobs["421614"], BLOB);
    assert.equal(b2.vaults["421614"], VAULT);
    const { seed: back } = await decryptSeed(JSON.stringify(b2), PW);
    assert.deepEqual(back, seed);
  });
});

describe("open key", () => {
  it("makes real keys and the vault key for each chain from the blob address", async () => {
    const seed = newSeed();
    assert.equal(isDegenerateKey(ml_dsa44.keygen(seed).publicKey), false);
    const key = openKey(seed, withAddresses(await encryptSeed(seed, PW), 421614, { blob: BLOB }));
    assert.equal(blobOn(key, 46630), undefined);
    assert.equal(vaultKeyOn(key, 46630), undefined);
    const vk = vaultKeyOn(key, 421614)!;
    assert.equal(vk.vaultKey, evmVaultKey(BLOB, key.blobCodehash));
    assert.equal(vk.keyHash, keccak256(vk.vaultKey));
  });
});

describe("waiting changes", () => {
  it("are described in plain words", () => {
    const tokens = {
      [VAULT]: { address: VAULT, symbol: "tUSD", decimals: 6, balance: 0n },
    } as const;
    assert.equal(
      describeAction(encodeAction("setTokenLimit", [BLOB, VAULT, 5_000_000n, 20_000_000n]), tokens),
      "Limit agent 0x1111…1111 to 5 tUSD a payment and 20 tUSD a day",
    );
    assert.equal(describeAction(encodeAction("setRecipientAllowed", [BLOB, true]), tokens), "Approve wallet 0x1111…1111");
    assert.equal(describeAction(encodeAction("unpause", []), tokens), "Unpause");
    assert.equal(describeAction("0x12345678", tokens), "A change this page can't read");
  });
});

describe("waiting times and budget saves", () => {
  it("never says 60 min", () => {
    assert.equal(waitText(48 * 3600 - 1), "in 48 h");
    assert.equal(waitText(48 * 3600 - 61), "in 47 h 59 min");
    assert.equal(waitText(3600), "in 1 h");
    assert.equal(waitText(59), "in 1 min");
    assert.equal(waitText(0), "now");
    assert.equal(waitText(5 * 86400), "in 5 days");
  });

  it("changing an active agent's limits doesn't also re-add the agent", () => {
    const now = 1_800_000_000;
    const agent = { active: true, expiry: now + 30 * 86400 };
    assert.equal(agentNeedsSet(agent, BigInt(agent.expiry + 11 * 60)), false, "same 30 days, a few minutes later");
    assert.equal(agentNeedsSet(agent, BigInt(agent.expiry + 30 * 86400)), true, "a real extension");
    assert.equal(agentNeedsSet(agent, BigInt(agent.expiry - 20 * 86400)), true, "a real shortening");
    assert.equal(agentNeedsSet({ active: false, expiry: 0 }, BigInt(now + 86400)), true);
    assert.equal(agentNeedsSet(undefined, BigInt(now + 86400)), true);
  });
});
