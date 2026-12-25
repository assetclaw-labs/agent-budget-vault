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
/// The vault's creation code is too big to sit inside the factory's own code (24 KB limit), so the
/// factory's constructor stores it in two data contracts and reads it back for each vault. The
/// vault code is exactly SharedAgentBudgetVault's, and predictVault gives the same address.
///
/// Deploy order: the SharedBudgetLedger on Reactive Network, then on each vault chain the hub
/// (pointing at the ledger), then this factory (pointing at the hub), then hub.bindFactory, then
/// ledger.addHub for each chain, then ledger.lock.
contract SharedBudgetVaultFactory is ISharedBudgetFactory {
    /// @notice 7 since a revoked agent can't come back through a change already queued (as in
    /// AgentBudgetVaultFactory VERSION 6) and the ledger's yes is only spent within
    /// SHARED_TIMEOUT of the request; 5 since vaults can share a daily budget across chains
    /// through Reactive Network. Everything from VERSION 4 (refund check, launch cap, first budget
    /// at creation) is kept.
    uint256 public constant VERSION = 7;

    IPqVerifier public immutable verifier;
    /// @notice The launch cap every vault from this factory carries, in dollars with 18
    /// decimals. Zero means none. Fixed at deploy.
    uint256 public immutable launchCap;
    address[] internal _launchTokens;
    /// @notice This chain's hub for the shared budget.
    address public immutable sharedHub;
    /// @notice The dollar stablecoins the shared budget counts, one dollar per whole token.
    address[] internal _sharedTokens;

    /// @dev The two halves of SharedAgentBudgetVault's creation code, each stored as the code of a
    /// data contract after a STOP byte, so it can't run.
    address internal immutable _codeA;
    address internal immutable _codeB;

    mapping(address owner => address vault) public vaultOf;
    mapping(address vault => bool) public isVault;

    event VaultCreated(address indexed owner, address indexed vault, address withdrawTo, address guardian);

    error VaultExists(address vault);
    error ZeroAddress();
    error StoreFailed();
    error CreateFailed();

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
        bytes memory code = type(SharedAgentBudgetVault).creationCode;
        uint256 half = code.length / 2;
        _codeA = _storeCode(code, 0, half);
        _codeB = _storeCode(code, half, code.length - half);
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
        bytes32 initCodeHash = keccak256(_initCode(owner, pqKeyHash, withdrawTo, guardian));
        return address(
            uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), _salt(owner), initCodeHash))))
        );
    }

    function _create(bytes32 pqKeyHash, address withdrawTo, address guardian) private returns (address vault) {
        address existing = vaultOf[msg.sender];
        if (existing != address(0)) revert VaultExists(existing);
        bytes memory init = _initCode(msg.sender, pqKeyHash, withdrawTo, guardian);
        bytes32 salt = _salt(msg.sender);
        assembly ("memory-safe") {
            vault := create2(0, add(init, 32), mload(init), salt)
        }
        if (vault == address(0)) revert CreateFailed();
        vaultOf[msg.sender] = vault;
        isVault[vault] = true;
        emit VaultCreated(msg.sender, vault, withdrawTo, guardian);
    }

    /// @dev SharedAgentBudgetVault's creation code, read back from the two data contracts, then
    /// its constructor arguments.
    function _initCode(address owner, bytes32 pqKeyHash, address withdrawTo, address guardian)
        private
        view
        returns (bytes memory)
    {
        address a = _codeA;
        address b = _codeB;
        uint256 la = a.code.length - 1;
        uint256 lb = b.code.length - 1;
        bytes memory code = new bytes(la + lb);
        assembly ("memory-safe") {
            extcodecopy(a, add(code, 32), 1, la)
            extcodecopy(b, add(add(code, 32), la), 1, lb)
        }
        return abi.encodePacked(
            code, abi.encode(owner, pqKeyHash, verifier, withdrawTo, guardian, launchCap, _launchTokens)
        );
    }

    /// @dev Deploys a data contract whose code is a STOP byte followed by code[start:start+len].
    function _storeCode(bytes memory code, uint256 start, uint256 len) private returns (address stored) {
        bytes memory data = new bytes(len);
        assembly ("memory-safe") {
            mcopy(add(data, 32), add(add(code, 32), start), len)
        }
        // PUSH2 size, DUP1, PUSH1 0x0a, RETURNDATASIZE, CODECOPY, RETURNDATASIZE, RETURN, then the
        // STOP byte and the data: returns everything after the 10-byte prefix as the new code.
        bytes memory init = abi.encodePacked(hex"61", uint16(len + 1), hex"80600a3d393df3", hex"00", data);
        assembly ("memory-safe") {
            stored := create(0, add(init, 32), mload(init))
        }
        if (stored == address(0)) revert StoreFailed();
    }

    function _salt(address owner) private pure returns (bytes32) {
        return bytes32(uint256(uint160(owner)));
    }
}
