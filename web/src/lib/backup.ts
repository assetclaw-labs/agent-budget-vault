// The owner's post-quantum key backup. The key is made from a 32-byte seed, and only the seed is
// kept: encrypted with AES-256-GCM under a key stretched from the owner's password with scrypt.
// The file also lists, per chain, the address of the key's "blob" contract, which the vault needs
// with every signature. Nothing here leaves the browser except as a file the owner saves.

import { scryptAsync } from "@noble/hashes/scrypt.js";
import { bytesToHex, hexToBytes, keccak256, type Hex } from "viem";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";

export const BACKUP_KIND = "assetclaw-pq-key-backup";
const AAD = new TextEncoder().encode(`${BACKUP_KIND} v1`);
// About a second on a phone. Saved in the file, so it can be raised later.
const SCRYPT = { N: 2 ** 15, r: 8, p: 1 };
export const MIN_PASSWORD = 12;

export interface KeyBackup {
  kind: typeof BACKUP_KIND;
  version: 1;
  /** keccak256 of the 1312-byte ML-DSA-44 public key, to check the password gave the right key. */
  publicKeyHash: Hex;
  kdf: { name: "scrypt"; N: number; r: number; p: number; salt: Hex };
  cipher: { name: "AES-GCM"; iv: Hex; data: Hex };
  /** Chain id (as a string) to the key's blob contract on that chain. */
  blobs: Record<string, Hex>;
  /** Chain id (as a string) to the vault this key owns there, for recovery after a lost wallet. */
  vaults: Record<string, Hex>;
  createdAt: string;
}

export function publicKeyHashOf(seed: Uint8Array): Hex {
  return keccak256(ml_dsa44.keygen(seed).publicKey);
}

async function aesKey(password: string, salt: Uint8Array, kdf: { N: number; r: number; p: number }) {
  const raw = await scryptAsync(new TextEncoder().encode(password.normalize("NFKC")), salt, {
    ...kdf,
    dkLen: 32,
  });
  return crypto.subtle.importKey("raw", raw as BufferSource, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function encryptSeed(
  seed: Uint8Array,
  password: string,
  blobs: Record<string, Hex> = {},
  vaults: Record<string, Hex> = {},
): Promise<KeyBackup> {
  if (seed.length !== 32) throw new Error("The seed must be 32 bytes.");
  if (password.length < MIN_PASSWORD) throw new Error(`Use a password of at least ${MIN_PASSWORD} characters.`);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await aesKey(password, salt, SCRYPT);
  const data = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: AAD }, key, seed as BufferSource),
  );
  return {
    kind: BACKUP_KIND,
    version: 1,
    publicKeyHash: publicKeyHashOf(seed),
    kdf: { name: "scrypt", ...SCRYPT, salt: bytesToHex(salt) },
    cipher: { name: "AES-GCM", iv: bytesToHex(iv), data: bytesToHex(data) },
    blobs: { ...blobs },
    vaults: { ...vaults },
    createdAt: new Date().toISOString(),
  };
}

/** Reads a backup file's text. Throws a plain message on a wrong password or a damaged file. */
export async function decryptSeed(text: string, password: string): Promise<{ seed: Uint8Array; backup: KeyBackup }> {
  const backup = parseBackup(text);
  const key = await aesKey(password, hexToBytes(backup.kdf.salt), backup.kdf);
  let seed: Uint8Array;
  try {
    seed = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: hexToBytes(backup.cipher.iv) as BufferSource, additionalData: AAD },
        key,
        hexToBytes(backup.cipher.data) as BufferSource,
      ),
    );
  } catch {
    throw new Error("Wrong password, or the file was changed.");
  }
  if (seed.length !== 32 || publicKeyHashOf(seed) !== backup.publicKeyHash) {
    throw new Error("This backup doesn't match its own key.");
  }
  return { seed, backup };
}

export function parseBackup(text: string): KeyBackup {
  let b: KeyBackup;
  try {
    b = JSON.parse(text);
  } catch {
    throw new Error("That isn't a key backup file.");
  }
  const hex = (v: unknown, bytes?: number) =>
    typeof v === "string" && /^0x[0-9a-fA-F]*$/.test(v) && (bytes === undefined || v.length === 2 + 2 * bytes);
  const ok =
    b?.kind === BACKUP_KIND &&
    b.version === 1 &&
    hex(b.publicKeyHash, 32) &&
    b.kdf?.name === "scrypt" &&
    [b.kdf.N, b.kdf.r, b.kdf.p].every((n) => Number.isInteger(n) && n > 0) &&
    b.kdf.N <= 2 ** 20 &&
    b.kdf.r <= 32 &&
    b.kdf.p <= 4 &&
    hex(b.kdf.salt, 16) &&
    b.cipher?.name === "AES-GCM" &&
    hex(b.cipher.iv, 12) &&
    hex(b.cipher.data, 48) &&
    typeof b.blobs === "object" &&
    b.blobs !== null &&
    Object.entries(b.blobs).every(([k, v]) => /^\d+$/.test(k) && hex(v, 20)) &&
    (b.vaults === undefined ||
      (typeof b.vaults === "object" &&
        b.vaults !== null &&
        Object.entries(b.vaults).every(([k, v]) => /^\d+$/.test(k) && hex(v, 20))));
  if (!ok) throw new Error("That isn't a key backup file this page can read.");
  return { ...b, vaults: b.vaults ?? {} };
}

/** The same backup with more blob or vault addresses; the encrypted seed is unchanged. */
export function withAddresses(b: KeyBackup, chainId: number, add: { blob?: Hex; vault?: Hex }): KeyBackup {
  const id = String(chainId);
  return {
    ...b,
    blobs: add.blob ? { ...b.blobs, [id]: add.blob } : b.blobs,
    vaults: add.vault ? { ...b.vaults, [id]: add.vault } : b.vaults,
  };
}
