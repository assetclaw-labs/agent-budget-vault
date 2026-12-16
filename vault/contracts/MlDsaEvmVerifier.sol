// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IPqVerifier} from "./IPqVerifier.sol";
import {IMLDSAVerifier} from "./pq/IMLDSAVerifier.sol";

/// @title  MlDsaEvmVerifier
/// @notice Lets the vault use the plain-EVM ML-DSA-44 verifier in ./pq (Fireblocks Labs, MIT)
///         through the same IPqVerifier interface as the Stylus verifier.
/// @dev    The EVM verifier reads a key from a "blob" contract: the owner's 1312-byte public
///         key expanded off-chain (agent/src/pqblob.ts) and deployed once as plain code.
///         Here `publicKey` is abi.encode(blobAddress, blobCodehash), 64 bytes, and the vault
///         stores keccak256 of it. So the vault's stored hash pins the blob by its code hash,
///         and every check re-reads EXTCODEHASH (Fireblocks SAFETY.md section 3.1, item 3).
///         Whoever registers a blob must build it from a genuine key they generated from a
///         seed; the owner tools do that and refuse degenerate keys (SAFETY.md 3.1, items 1-2).
contract MlDsaEvmVerifier is IPqVerifier {
    IMLDSAVerifier public immutable inner;

    constructor(IMLDSAVerifier inner_) {
        inner = inner_;
    }

    function verify(bytes calldata publicKey, bytes calldata message, bytes calldata signature)
        external
        view
        returns (bool)
    {
        (bool ok, address blob) = _blob(publicKey);
        if (!ok) return false;
        try inner.verifyWithContext(blob, message, "", signature) returns (bool accepted) {
            return accepted;
        } catch {
            return false;
        }
    }

    function verifyWithContext(
        bytes calldata publicKey,
        bytes calldata message,
        bytes calldata context,
        bytes calldata signature
    ) external view returns (bool) {
        (bool ok, address blob) = _blob(publicKey);
        if (!ok) return false;
        try inner.verifyWithContext(blob, message, context, signature) returns (bool accepted) {
            return accepted;
        } catch {
            return false;
        }
    }

    function keyHash(bytes calldata publicKey) external pure returns (bytes32) {
        return keccak256(publicKey);
    }

    /// @dev The blob address, if `publicKey` is exactly abi.encode(address, bytes32) and the
    ///      code at that address still has that hash.
    function _blob(bytes calldata publicKey) private view returns (bool ok, address blob) {
        if (publicKey.length != 64) return (false, address(0));
        bytes32 codehash;
        (blob, codehash) = abi.decode(publicKey, (address, bytes32));
        if (codehash == bytes32(0) || blob.codehash != codehash) return (false, address(0));
        return (true, blob);
    }
}
