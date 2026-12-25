// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IReactivePayable} from "./ISharedBudget.sol";

/// @title ReactivePayer
/// @notice Pays Reactive Network for its work. The ledger pays the system contract in REACT for
/// each reactive transaction, and each hub pays its chain's callback proxy in that chain's gas
/// token for each callback. Either one calls pay() when payment is due, and a contract that owes
/// anything gets no more reactive transactions or callbacks until the debt is paid.
/// @dev Same interface as Reactive's AbstractPayer (pay, receive), written here so this repo
/// stays MIT. Anyone can top a contract up by sending it the gas token, and anyone can settle
/// its debt from its own balance with coverDebt().
abstract contract ReactivePayer {
    /// @notice The only address that can ask for payment: the system contract or a callback proxy.
    IReactivePayable public immutable serviceProvider;

    error NotServiceProvider(address sender);
    error InsufficientFunds(uint256 required, uint256 available);
    error TransferFailed();

    constructor(IReactivePayable serviceProvider_) {
        serviceProvider = serviceProvider_;
    }

    /// @notice Takes the gas token that pays for Reactive's work.
    receive() external payable virtual {}

    modifier onlyServiceProvider() {
        if (msg.sender != address(serviceProvider)) revert NotServiceProvider(msg.sender);
        _;
    }

    /// @notice Called by the service provider when payment is due.
    function pay(uint256 amount) external onlyServiceProvider {
        _pay(amount);
    }

    /// @notice Pays whatever this contract owes from its own balance, so it starts receiving again.
    function coverDebt() external {
        _pay(serviceProvider.debt(address(this)));
    }

    /// @dev Only ever pays the service provider, the one address fixed at deploy.
    function _pay(uint256 amount) internal {
        if (amount == 0) return;
        if (address(this).balance < amount) revert InsufficientFunds(amount, address(this).balance);
        (bool ok,) = payable(address(serviceProvider)).call{value: amount}("");
        if (!ok) revert TransferFailed();
    }
}
