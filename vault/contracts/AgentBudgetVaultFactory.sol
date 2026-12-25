// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AgentBudgetVault} from "./AgentBudgetVault.sol";
import {IPqVerifier} from "./IPqVerifier.sol";
import {LaunchRules} from "./LaunchRules.sol";

/// @title AgentBudgetVaultFactory
/// @notice Makes one AgentBudgetVault per owner, at an address that can be worked out
/// in advance. The factory keeps no keys and has no admin.
contract AgentBudgetVaultFactory {
    /// @notice 6 since a revoked agent can't come back through a change that was already
    /// queued when it was revoked (5 is the shared-budget factory); 4 since vaults can check who
    /// an approved call names for a refund (setRefundArgument); 3 since vaults carry the factory's launch cap; 2 since vaults can take their
    /// first budget at creation (createVaultWithSetup). The first factories had no VERSION.
    uint256 public constant VERSION = 6;

    /// @notice The ML-DSA-44 verifier every vault from this factory uses.
    IPqVerifier public immutable verifier;
    /// @notice The launch cap every vault from this factory carries, in dollars with 18
    /// decimals. Zero means none. Fixed at deploy: nobody can change it. After an outside
    /// review, a new factory without a cap takes this one's place.
    uint256 public immutable launchCap;
    address[] internal _launchTokens;

    mapping(address owner => address vault) public vaultOf;

    event VaultCreated(address indexed owner, address indexed vault, address withdrawTo, address guardian);

    error VaultExists(address vault);

    constructor(IPqVerifier verifier_, uint256 launchCap_, address[] memory launchTokens_) {
        LaunchRules.check(launchCap_, launchTokens_);
        verifier = verifier_;
        launchCap = launchCap_;
        _launchTokens = launchTokens_;
    }

    /// @notice The stablecoins agents may use while the launch cap applies. Empty when there is no cap.
    function launchTokens() external view returns (address[] memory) {
        return _launchTokens;
    }

    /// @notice Make the caller's vault. The caller's wallet becomes its owner, and
    /// `pqKeyHash` (keccak256 of their ML-DSA-44 public key) its post-quantum key.
    /// Every agent and limit added later waits 48 hours.
    function createVault(bytes32 pqKeyHash, address withdrawTo, address guardian) external returns (address vault) {
        vault = _create(pqKeyHash, withdrawTo, guardian);
        AgentBudgetVault(vault).initialSetup(new bytes[](0));
    }

    /// @notice Make the caller's vault and give it its first budget at once: `setup` holds
    /// encoded calls to setAgent, setTokenLimit, setCallAllowed, setRecipientAllowed or
    /// setPrivateRecipientsRoot. They take effect in this transaction, before the vault
    /// holds any money. Every later change that loosens limits waits 48 hours.
    function createVaultWithSetup(bytes32 pqKeyHash, address withdrawTo, address guardian, bytes[] calldata setup)
        external
        returns (address vault)
    {
        vault = _create(pqKeyHash, withdrawTo, guardian);
        AgentBudgetVault(vault).initialSetup(setup);
    }

    /// @notice The address createVault would give this owner with these settings.
    function predictVault(address owner, bytes32 pqKeyHash, address withdrawTo, address guardian)
        external
        view
        returns (address)
    {
        bytes32 initCodeHash = keccak256(
            abi.encodePacked(
                type(AgentBudgetVault).creationCode, abi.encode(owner, pqKeyHash, verifier, withdrawTo, guardian, launchCap, _launchTokens)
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
            new AgentBudgetVault{salt: _salt(msg.sender)}(
                msg.sender, pqKeyHash, verifier, withdrawTo, guardian, launchCap, _launchTokens
            )
        );
        vaultOf[msg.sender] = vault;
        emit VaultCreated(msg.sender, vault, withdrawTo, guardian);
    }

    function _salt(address owner) private pure returns (bytes32) {
        return bytes32(uint256(uint160(owner)));
    }
}
