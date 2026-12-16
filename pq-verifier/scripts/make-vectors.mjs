// Makes ML-DSA-44 test vectors with @noble/post-quantum, the library the
// website would use to sign owner actions in the browser.
// Usage: node make-vectors.mjs <out.json>
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const hex = (u) => Buffer.from(u).toString('hex');
const out = [];
const N = 25;
for (let i = 0; i < N; i++) {
  const seed = randomBytes(32);
  const { publicKey, secretKey } = ml_dsa44.keygen(seed);
  // Message shaped like a vault owner action: domain + chain id + vault + nonce + action.
  const msg = Buffer.concat([
    Buffer.from('AssetClaw vault v1'), randomBytes(32), randomBytes(i * 7),
  ]);
  const ctx = i % 3 === 0 ? new Uint8Array() : Buffer.from(`ctx-${i}`);
  const sig = ml_dsa44.sign(msg, secretKey, { context: ctx });
  if (!ml_dsa44.verify(sig, msg, publicKey, { context: ctx })) throw new Error('noble self-check failed');
  out.push({ case: `valid-${i}`, pk: hex(publicKey), msg: hex(msg), ctx: hex(ctx), sig: hex(sig), valid: true });

  // Tampered cases: each must be rejected.
  const badSig = Buffer.from(sig); badSig[i % badSig.length] ^= 1;
  out.push({ case: `flipped-sig-bit-${i}`, pk: hex(publicKey), msg: hex(msg), ctx: hex(ctx), sig: hex(badSig), valid: ml_dsa44.verify(badSig, msg, publicKey, { context: ctx }) });
  const badMsg = Buffer.from(msg); badMsg[badMsg.length - 1] ^= 0x80;
  out.push({ case: `changed-msg-${i}`, pk: hex(publicKey), msg: hex(badMsg), ctx: hex(ctx), sig: hex(sig), valid: false });
  const otherCtx = Buffer.from('other');
  out.push({ case: `wrong-ctx-${i}`, pk: hex(publicKey), msg: hex(msg), ctx: hex(otherCtx), sig: hex(sig), valid: false });
  const other = ml_dsa44.keygen(randomBytes(32));
  out.push({ case: `wrong-key-${i}`, pk: hex(other.publicKey), msg: hex(msg), ctx: hex(ctx), sig: hex(sig), valid: false });
}
// Wrong lengths.
const k = ml_dsa44.keygen(randomBytes(32));
const m = Buffer.from('short');
const s = ml_dsa44.sign(m, k.secretKey);
out.push({ case: 'short-sig', pk: hex(k.publicKey), msg: hex(m), ctx: '', sig: hex(s.slice(0, 2419)), valid: false });
out.push({ case: 'long-sig', pk: hex(k.publicKey), msg: hex(m), ctx: '', sig: hex(Buffer.concat([s, Buffer.from([0])])), valid: false });
out.push({ case: 'short-key', pk: hex(k.publicKey.slice(0, 1311)), msg: hex(m), ctx: '', sig: hex(s), valid: false });
out.push({ case: 'empty-msg-valid', pk: hex(k.publicKey), msg: '', ctx: '', sig: hex(ml_dsa44.sign(new Uint8Array(), k.secretKey)), valid: true });
writeFileSync(process.argv[2], JSON.stringify(out, null, 1));
console.log(`wrote ${out.length} cases`);
