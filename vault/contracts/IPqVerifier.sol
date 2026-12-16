// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice An ML-DSA-44 (FIPS 204) verifier: MlDsaEvmVerifier (plain EVM, works today) or the
///         Stylus contract in ../pq-verifier (for when Arbitrum reopens Stylus activations).
///         What `publicKey` holds depends on the verifier; the vault only stores its keccak256.
interface IPqVerifier {
    function verify(bytes calldata publicKey, bytes calldata message, bytes calldata signature)
        external
        view
        returns (bool);

    function verifyWithContext(
        bytes calldata publicKey,
        bytes calldata message,
        bytes calldata context,
        bytes calldata signature
    ) external view returns (bool);

    function keyHash(bytes calldata publicKey) external view returns (bytes32);
}
