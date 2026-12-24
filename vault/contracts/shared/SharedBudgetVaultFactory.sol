// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {SharedAgentBudgetVault} from "./SharedAgentBudgetVault.sol";
import {IPqVerifier} from "../IPqVerifier.sol";
import {LaunchRules} from "../LaunchRules.sol";
import {ISharedBudgetFactory} from "./ISharedBudget.sol";

/// @title SharedBudgetVaultFactory
/// @notice Makes one SharedAgentBudgetVault per owner, like AgentBudgetVaultFactory, with this
/// chain's SharedBudgetHub built in, so an owner's vaults on several chains can share one daily
/// budget. The factory keeps no keys and has no admin.
///
/// Deploy order: the SharedBudgetLedger on Reactive Network, then on each vault chain the hub
/// (pointing at the ledger), then this factory (pointing at the hub), then hub.bindFactory, then
/// ledger.addHub for each chain, then ledger.lock.
contract SharedBudgetVaultFactory is ISharedBudgetFactory {
    /// @notice 5 since vaults can share a daily budget across chains through Reactive Network.
    /// Everything from VERSION 4 (refund check, launch cap, first budget at creation) is kept.
    uint256 public constant VERSION = 5;

    IPqVerifier public immutable verifier;
    /// @notice The launch cap every vault from this factory carries, in dollars with 18
    /// decimals. Zero means none. Fixed at deploy.
    uint256 public immutable launchCap;
    address[] internal _launchTokens;
    /// @notice This chain's hub for the shared budget.
    address public immutable sharedHub;
    /// @notice The dollar stablecoins the shared budget counts, one dollar per whole token.
    address[] internal _sharedTokens;

    mapping(address owner => address vault) public vaultOf;
    mapping(address vault => bool) public isVault;

    event VaultCreated(address indexed owner, address indexed vault, address withdrawTo, address guardian);

    error VaultExists(address vault);
    error ZeroAddress();

    constructor(
        IPqVerifier verifier_,
        uint256 launchCap_,
        address[] memory launchTokens_,
        address sharedHub_,
        address[] memory sharedTokens_
    ) {
        LaunchRules.check(launchCap_, launchTokens_);
        if (sharedHub_ == address(0)) revert ZeroAddress();
        // Same checks as a launch token list: 1 to 8 distinct contracts, at most 18 decimals.
        LaunchRules.check(1, sharedTokens_);
        verifier = verifier_;
        launchCap = launchCap_;
        _launchTokens = launchTokens_;
        sharedHub = sharedHub_;
        _sharedTokens = sharedTokens_;
    }

    function launchTokens() external view returns (address[] memory) {
        return _launchTokens;
    }

    function sharedTokens() external view returns (address[] memory) {
        return _sharedTokens;
    }

    /// @notice Make the caller's vault, owned by the caller's wallet.
    function createVault(bytes32 pqKeyHash, address withdrawTo, address guardian) external returns (address vault) {
        vault = _create(pqKeyHash, withdrawTo, guardian);
        SharedAgentBudgetVault(vault).initialSetup(new bytes[](0));
    }

    /// @notice Make the caller's vault and give it its first budget at once. `setup` may also
    /// hold setSharedBudget, to link the vault from the start.
    function createVaultWithSetup(bytes32 pqKeyHash, address withdrawTo, address guardian, bytes[] calldata setup)
        external
        returns (address vault)
    {
        vault = _create(pqKeyHash, withdrawTo, guardian);
        SharedAgentBudgetVault(vault).initialSetup(setup);
    }

    /// @notice The address createVault would give this owner with these settings.
    function predictVault(address owner, bytes32 pqKeyHash, address withdrawTo, address guardian)
        external
        view
        returns (address)
    {
        bytes32 initCodeHash = keccak256(
            abi.encodePacked(
                type(SharedAgentBudgetVault).creationCode,
                abi.encode(owner, pqKeyHash, verifier, withdrawTo, guardian, launchCap, _launchTokens)
            )
        );
        return address(
            uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), _salt(owner), initCodeHash))))
        );
    }

    function _create(bytes32 pqKeyHash, address withdrawTo, address guardian) private returns (address vault) {
        address existing = vaultOf[msg.sender];
        if (existing != address(0)) revert VaultExists(existing);
        vault = address(
            new SharedAgentBudgetVault{salt: _salt(msg.sender)}(
                msg.sender, pqKeyHash, verifier, withdrawTo, guardian, launchCap, _launchTokens
            )
        );
        vaultOf[msg.sender] = vault;
        isVault[vault] = true;
        emit VaultCreated(msg.sender, vault, withdrawTo, guardian);
    }

    function _salt(address owner) private pure returns (bytes32) {
        return bytes32(uint256(uint160(owner)));
    }
}
