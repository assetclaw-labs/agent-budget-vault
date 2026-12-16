// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AgentBudgetVault} from "./AgentBudgetVault.sol";
import {IPqVerifier} from "./IPqVerifier.sol";

/// @title AgentBudgetVaultFactory
/// @notice Makes one AgentBudgetVault per owner, at an address that can be worked out
/// in advance. The factory keeps no keys and has no admin.
contract AgentBudgetVaultFactory {
    /// @notice The ML-DSA-44 verifier every vault from this factory uses.
    IPqVerifier public immutable verifier;

    mapping(address owner => address vault) public vaultOf;

    event VaultCreated(address indexed owner, address indexed vault, address withdrawTo, address guardian);

    error VaultExists(address vault);

    constructor(IPqVerifier verifier_) {
        verifier = verifier_;
    }

    /// @notice Make the caller's vault. The caller's wallet becomes its owner, and
    /// `pqKeyHash` (keccak256 of their ML-DSA-44 public key) its post-quantum key.
    function createVault(bytes32 pqKeyHash, address withdrawTo, address guardian) external returns (address vault) {
        address existing = vaultOf[msg.sender];
        if (existing != address(0)) revert VaultExists(existing);
        vault = address(
            new AgentBudgetVault{salt: _salt(msg.sender)}(msg.sender, pqKeyHash, verifier, withdrawTo, guardian)
        );
        vaultOf[msg.sender] = vault;
        emit VaultCreated(msg.sender, vault, withdrawTo, guardian);
    }

    /// @notice The address createVault would give this owner with these settings.
    function predictVault(address owner, bytes32 pqKeyHash, address withdrawTo, address guardian)
        external
        view
        returns (address)
    {
        bytes32 initCodeHash = keccak256(
            abi.encodePacked(
                type(AgentBudgetVault).creationCode, abi.encode(owner, pqKeyHash, verifier, withdrawTo, guardian)
            )
        );
        return address(
            uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), _salt(owner), initCodeHash))))
        );
    }

    function _salt(address owner) private pure returns (bytes32) {
        return bytes32(uint256(uint160(owner)));
    }
}
