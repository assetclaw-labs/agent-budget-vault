# AssetClaw post-quantum verifier (Stylus)

An Arbitrum Stylus contract that checks ML-DSA-44 signatures (NIST FIPS 204) on-chain.
It is the week-1 spike for the AssetClaw Agent Budget Vault: the vault's owner actions will
need both a normal wallet signature and an ML-DSA-44 signature checked by this contract.

Status: built and tested locally. Nothing is deployed. Unaudited, research code.

## Interface

See IPqVerifier.sol (exported with `cargo stylus export-abi`).

- `verify(bytes publicKey, bytes message, bytes signature) returns (bool)`: empty context.
- `verifyWithContext(bytes publicKey, bytes message, bytes context, bytes signature) returns (bool)`
- `keyHash(bytes publicKey) returns (bytes32)`: keccak256 of the 1312-byte key, so the vault can store
  a 32-byte commitment instead of the whole key.

Bad lengths, bad encodings and wrong signatures all return false; nothing reverts.

## Results (Dec 16, 2026)

- Correctness: matches all 15 NIST ACVP ML-DSA-44 sigVer cases (3 valid) and all 129 cases made with
  @noble/post-quantum 0.8.0, the library the website will use (26 valid; the rest are flipped bits,
  changed messages, wrong context, wrong key and bad lengths).
  Also matches all 180 cases of Google's Wycheproof ML-DSA-44 verification set (Apache-2.0), in
  tests/wycheproof-mldsa44-verify.json.
- Size: 52,659 bytes raw, 15.0 KB compressed (`cargo stylus check`). Fits the old 24 KB limit, so it
  does not need ArbOS 61.
- Gas (estimate): about 55k to 64k gas for the verification math, from the Stylus ink table applied to
  the compiled wasm. Calldata for the 3.7 KB of key and signature, memory and call overhead add more:
  roughly 120k to 200k all in. Fireblocks' Solidity ML-DSA-44 verifier costs about 1.23M. The exact
  figure needs a deploy on Arbitrum Sepolia.

## Run the tests

```
rustup target add wasm32-unknown-unknown
cargo test --test vectors     # not --release: that profile's panic=abort breaks the test build
cargo stylus check          # needs an RPC endpoint
```

Regenerate the browser-library vectors: `node scripts/make-vectors.mjs tests/noble-vectors.json`
(needs `@noble/post-quantum` installed).

## Dependencies

- stylus-sdk 0.10.10
- ml-dsa 0.1.3 (RustCrypto), never independently audited, MIT or Apache-2.0
- Cargo.lock pins syn 2.0.117 and the alloy-sol crates at 1.6.0, because stylus-proc 0.10.10 does not
  build with newer ones.
