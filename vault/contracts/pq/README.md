# Plain-EVM ML-DSA-44 verifier

These files come from [fireblocks-labs/evm-ml-dsa-verifier](https://github.com/fireblocks-labs/evm-ml-dsa-verifier)
at commit `cca262b5` (2 September 2026), under the MIT licence in
[LICENSE-fireblocks](LICENSE-fireblocks). The Keccak helper it calls is
[../../pq-helpers/f1600_170.hex](../../pq-helpers/f1600_170.hex), unchanged; the verifier pins it by
code hash.

**Unaudited research code**, as upstream says. We use it because Arbitrum paused new Stylus
activations on 2 October 2026, so the Stylus verifier in [pq-verifier](../../../pq-verifier/) can't
be deployed for now.

## What we changed

Only `MLDSA44Verifier.sol` and `IMLDSAVerifier.sol`, marked `AssetClaw:` in the code:

- `verifyWithContext(pkBlob, message, context, signature)` replaces `verify(pkBlob, message,
  signature)`. It forms FIPS 204's `M' = 0x00 || len(context) || context || M`, where upstream
  allowed only the empty context. An empty context gives upstream's answer.
- There's one entry point instead of two, because the compiler copies the whole check into each
  one, and two didn't fit Ethereum's 24,576-byte contract limit. Ours is 24,142 bytes.

The arithmetic is unchanged. It's compiled with solc 0.8.30 and the IR pipeline like upstream,
for the `cancun` EVM (Arbitrum) instead of `osaka`.

## How we meet upstream's deployment rules (docs/SAFETY.md, section 3)

- **The key blob must come from a genuine key.** The owner tools in
  [agent/src/pqblob.ts](../../../agent/src/pqblob.ts) make the key from its 32-byte seed with ML-DSA
  KeyGen and build the blob from that key themselves, so they never register a key they didn't
  derive. They also refuse keys that fail upstream's degenerate-key floor.
- **Pin the blob by code hash.** [MlDsaEvmVerifier](../MlDsaEvmVerifier.sol) takes the owner's
  key as `abi.encode(blobAddress, blobCodehash)`. The vault stores the hash of those 64 bytes, and
  every check compares the blob's current code hash with the pinned one.
- **Exact sizes, canonical coefficients, the EIP-3541 prefix.** The blob builder is a port of
  upstream `prepare.py`. Its output is checked by the verifier accepting all 15 NIST ACVP and
  129 noble vectors (with context strings) in
  [agent/test/evm-verifier.test.ts](../../../agent/test/evm-verifier.test.ts). Removing the
  context-length byte makes those tests fail.
