// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ReactivePayer} from "./ReactivePayer.sol";
import {IReactivePayable, ISharedBudgetFactory, ISharedBudgetHub, ISharedBudgetVault} from "./ISharedBudget.sol";

/// @title SharedBudgetHub
/// @notice One per vault chain. Vaults from its factory report shared-budget requests here, the
/// ledger on Reactive Network watches these events, and its answers come back here through
/// Reactive's callback proxy and go on to the vault.
///
/// The hub only passes messages along: it holds no tokens and can't move a vault's money. It
/// keeps the chain's gas token to pay Reactive for callbacks, which anyone can top up.
/// @dev Unaudited. Do not deposit real funds.
contract SharedBudgetHub is ReactivePayer, ISharedBudgetHub {
    /// @notice The ledger on Reactive Network: the only reactive contract whose answers count.
    address public immutable ledger;
    /// @notice The address that deployed the hub. It can bind the factory once, and nothing else.
    address public immutable deployer;
    /// @notice The factory whose vaults may use this hub. Set once.
    ISharedBudgetFactory public factory;

    /// @notice A vault joined its owner's shared budget (capUsd above zero) or left it (zero).
    /// `group` is the owner wallet at the time. Dollars have 18 decimals.
    event Linked(address indexed group, address indexed vault, uint256 capUsd, uint64 linkNonce);
    /// @notice A vault asks the ledger to reserve `amountUsd` of the shared budget for request `id`.
    event SpendRequested(
        address indexed group, address indexed vault, uint256 indexed id, uint256 amountUsd, uint256 capUsd, uint64 linkNonce
    );
    /// @notice An approved request spent only `spentUsd`, so the ledger can give back the rest.
    event SpendSettled(address indexed vault, uint256 indexed id, uint256 spentUsd);
    /// @notice A request was given up (it expired or failed), so the ledger can give it all back.
    event SpendReleased(address indexed vault, uint256 indexed id);
    /// @notice The ledger's answer reached this chain. `delivered` is false if the vault reverted.
    event DecisionDelivered(address indexed vault, uint256 indexed id, bool approved, bool delivered);
    event FactoryBound(address indexed factory);

    error NotAVault(address caller);
    error NotLedger(address sender);
    error NotDeployer();
    error AlreadyBound();
    error WrongFactory(address factory);
    error ZeroAddress();

    /// @param callbackProxy Reactive's callback proxy on this chain.
    /// @param ledger_ The SharedBudgetLedger on Reactive Network, deployed first.
    constructor(IReactivePayable callbackProxy, address ledger_) payable ReactivePayer(callbackProxy) {
        if (address(callbackProxy) == address(0) || ledger_ == address(0)) revert ZeroAddress();
        ledger = ledger_;
        deployer = msg.sender;
    }

    /// @notice The deployer binds the factory made for this hub, once.
    function bindFactory(ISharedBudgetFactory factory_) external {
        if (msg.sender != deployer) revert NotDeployer();
        if (address(factory) != address(0)) revert AlreadyBound();
        if (factory_.sharedHub() != address(this)) revert WrongFactory(address(factory_));
        factory = factory_;
        emit FactoryBound(address(factory_));
    }

    modifier onlyVault() {
        ISharedBudgetFactory f = factory;
        if (address(f) == address(0) || !f.isVault(msg.sender)) revert NotAVault(msg.sender);
        _;
    }

    // ------------------------------------------------------------------
    // From vaults
    // ------------------------------------------------------------------

    function link(address group, uint256 capUsd, uint64 linkNonce) external onlyVault {
        emit Linked(group, msg.sender, capUsd, linkNonce);
    }

    function request(address group, uint256 id, uint256 amountUsd, uint256 capUsd, uint64 linkNonce)
        external
        onlyVault
    {
        emit SpendRequested(group, msg.sender, id, amountUsd, capUsd, linkNonce);
    }

    function settle(uint256 id, uint256 spentUsd) external onlyVault {
        emit SpendSettled(msg.sender, id, spentUsd);
    }

    function release(uint256 id) external onlyVault {
        emit SpendReleased(msg.sender, id);
    }

    // ------------------------------------------------------------------
    // From the ledger, through Reactive's callback proxy
    // ------------------------------------------------------------------

    /// @notice Passes the ledger's answer to the vault. Only the callback proxy can call this,
    /// and only for callbacks the ledger asked for.
    /// @dev The vault's answer is caught, so a vault that reverts (or runs out of gas) leaves its
    /// request pending until it expires, and the callback is still recorded here.
    function decide(address sender, address vault, uint256 id, bool approved) external onlyServiceProvider {
        if (sender != ledger) revert NotLedger(sender);
        if (!factory.isVault(vault)) revert NotAVault(vault);
        bool delivered = false;
        try ISharedBudgetVault(vault).sharedDecision(id, approved) {
            delivered = true;
        } catch {}
        emit DecisionDelivered(vault, id, approved, delivered);
    }
}
