// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// Interfaces for the shared daily budget: one dollar total for an owner's vaults on several
// chains, kept by a reactive contract on Reactive Network (SharedBudgetLedger).
//
// The Reactive Network declarations below are written from Reactive's published ABI
// (github.com/Reactive-Network/reactive-lib-omni and dev.reactive.network), so the contracts
// here don't depend on that library. They match it call for call.

/// @notice What Reactive's system contract and its callback proxies have in common.
interface IReactivePayable {
    receive() external payable;

    /// @notice What `contract_` owes for reactive transactions or callbacks.
    function debt(address contract_) external view returns (uint256);
}

/// @notice Reactive Network's system contract, at 0x8888888888888888888888888888888888888888
/// on Reactive Mainnet and on the Lasna testnet.
interface IReactiveSystem is IReactivePayable {
    struct CallbackConfiguration_V_1_0 {
        uint256 chainId;
        address recipient;
        uint64 gasLimit;
        bytes payload;
    }

    function subscribe(
        uint256 chainId_,
        address contract_,
        uint256 topic0_,
        uint256 topic1_,
        uint256 topic2_,
        uint256 topic3_
    ) external;

    function unsubscribe(
        uint256 chainId_,
        address contract_,
        uint256 topic0_,
        uint256 topic1_,
        uint256 topic2_,
        uint256 topic3_
    ) external;

    /// @notice Asks Reactive to call `recipient` on `chainId`. Reactive writes the calling
    /// reactive contract's address over the payload's first argument.
    function requestCallbackV_1_0(CallbackConfiguration_V_1_0 memory config_) external;
}

/// @notice A log from a watched chain, as Reactive's system contract hands it to react().
struct LogRecord {
    uint256 chainId;
    address contractAddress;
    uint256 topic0;
    uint256 topic1;
    uint256 topic2;
    uint256 topic3;
    bytes data;
    uint256 blockNumber;
    uint256 opCode;
    uint256 blockHash;
    uint256 txHash;
    uint256 logIndex;
}

/// @notice The hub on each vault chain: vaults report to it, and the ledger answers through it.
interface ISharedBudgetHub {
    function link(address group, uint256 capUsd, uint64 linkNonce) external;

    function request(address group, uint256 id, uint256 amountUsd, uint256 capUsd, uint64 linkNonce) external;

    function settle(uint256 id, uint256 spentUsd) external;

    function release(uint256 id) external;

    /// @notice The ledger's answer, delivered by Reactive's callback proxy. Reactive writes the
    /// ledger's address over `sender`.
    function decide(address sender, address vault, uint256 id, bool approved) external;
}

/// @notice What a vault with the shared budget lets its hub call.
interface ISharedBudgetVault {
    function sharedDecision(uint256 id, bool approved) external;
}

/// @notice What the hub asks the factory that made the vaults.
interface ISharedBudgetFactory {
    function isVault(address vault) external view returns (bool);

    function sharedHub() external view returns (address);

    function sharedTokens() external view returns (address[] memory);
}
