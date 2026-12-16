//! ML-DSA-44 (FIPS 204) signature verifier for Arbitrum Stylus.
//!
//! Spike for the AssetClaw Agent Budget Vault: the vault's owner actions need a
//! post-quantum signature in addition to the usual wallet signature. Solidity
//! contracts call `verify` on this contract.
//!
//! Pure FIPS 204 ML-DSA with a context string (empty by default), so signatures
//! made by @noble/post-quantum `ml_dsa44.sign(msg, secretKey)` verify here.
//!
//! The vault, not this contract, binds chain id, vault address and nonce into
//! `message`. This contract only answers "is this signature valid for this key".
#![cfg_attr(not(any(test, feature = "export-abi")), no_main)]
extern crate alloc;

use alloc::vec::Vec;
use ml_dsa::{EncodedSignature, EncodedVerifyingKey, MlDsa44, Signature, VerifyingKey};
use stylus_sdk::{abi::Bytes, prelude::*};

/// Public key length for ML-DSA-44, in bytes.
pub const PUBLIC_KEY_LEN: usize = 1312;
/// Signature length for ML-DSA-44, in bytes.
pub const SIGNATURE_LEN: usize = 2420;
/// Longest context string FIPS 204 allows.
pub const MAX_CONTEXT_LEN: usize = 255;

/// Plain Rust check, shared by the contract and the native tests.
/// Returns false (never panics) on wrong lengths or a malformed signature.
pub fn verify_ml_dsa_44(public_key: &[u8], message: &[u8], context: &[u8], signature: &[u8]) -> bool {
    if public_key.len() != PUBLIC_KEY_LEN
        || signature.len() != SIGNATURE_LEN
        || context.len() > MAX_CONTEXT_LEN
    {
        return false;
    }
    let Ok(pk_enc) = EncodedVerifyingKey::<MlDsa44>::try_from(public_key) else {
        return false;
    };
    let Ok(sig_enc) = EncodedSignature::<MlDsa44>::try_from(signature) else {
        return false;
    };
    let vk = VerifyingKey::<MlDsa44>::decode(&pk_enc);
    let Some(sig) = Signature::<MlDsa44>::decode(&sig_enc) else {
        return false;
    };
    vk.verify_with_context(message, context, &sig)
}

#[storage]
#[entrypoint]
pub struct PqVerifier;

#[public]
impl PqVerifier {
    /// verify(bytes publicKey, bytes message, bytes signature) returns (bool)
    /// Empty FIPS 204 context.
    pub fn verify(&self, public_key: Bytes, message: Bytes, signature: Bytes) -> bool {
        verify_ml_dsa_44(&public_key, &message, &[], &signature)
    }

    /// verifyWithContext(bytes publicKey, bytes message, bytes context, bytes signature) returns (bool)
    pub fn verify_with_context(
        &self,
        public_key: Bytes,
        message: Bytes,
        context: Bytes,
        signature: Bytes,
    ) -> bool {
        verify_ml_dsa_44(&public_key, &message, &context, &signature)
    }

    /// keyHash(bytes publicKey) returns (bytes32): what the vault stores instead of the 1312-byte key.
    pub fn key_hash(&self, public_key: Bytes) -> stylus_sdk::alloy_primitives::B256 {
        stylus_sdk::crypto::keccak(public_key.as_ref() as &[u8])
    }
}

#[allow(dead_code)]
fn _unused(_: Vec<u8>) {}
