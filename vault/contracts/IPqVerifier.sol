// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice The ML-DSA-44 (FIPS 204) verifier in ../pq-verifier, a Stylus contract.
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
