// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ReactivePayer} from "./ReactivePayer.sol";
import {IReactivePayable, IReactiveSystem, ISharedBudgetHub, LogRecord} from "./ISharedBudget.sol";

/// @title SharedBudgetLedger
/// @notice A reactive contract on Reactive Network that keeps one daily dollar total for all of
/// an owner's linked vaults, on every chain it watches.
///
/// It watches each chain's SharedBudgetHub. When a vault asks to spend, the ledger adds the
/// amount to the owner's total for the day if it fits under the shared cap, and answers yes or
/// no through Reactive's callback proxy. Totals start again at 00:00 UTC each day.
///
/// The ledger can only make spending stricter. Each vault still enforces its own caps, allow
/// lists and pause, so a wrong "yes" from here can never let an agent past a vault's own limits.
/// If the ledger stops answering, linked vaults wait and spend nothing.
///
/// The shared cap is the lowest cap any linked vault in the group has set, so no vault's owner
/// setting is ever loosened by another. A group is the owner's wallet address.
///
/// Logs can arrive late, twice or out of order, so every request is tracked by
/// (chain, vault, id) and counted once: a duplicate is ignored, and a request that its vault
/// already gave up before the ledger saw it is never approved.
/// @dev Unaudited. The owner key can add hubs until lock() is called, and nothing else.
contract SharedBudgetLedger is ReactivePayer {
    IReactiveSystem internal constant SYSTEM = IReactiveSystem(payable(0x8888888888888888888888888888888888888888));
    /// @dev Reactive's wildcard for "any value" in a subscription.
    uint256 internal constant REACTIVE_IGNORE = 0xa65f96fc951c35ead38878e0f0b7a3c744a6f5ccc1476b313353ce31712313ad;

    /// @dev The SharedBudgetHub events the ledger reads (the tests check they match the hub).
    uint256 public constant LINKED_TOPIC = uint256(keccak256("Linked(address,address,uint256,uint64)"));
    uint256 public constant REQUESTED_TOPIC =
        uint256(keccak256("SpendRequested(address,address,uint256,uint256,uint256,uint64)"));
    uint256 public constant SETTLED_TOPIC = uint256(keccak256("SpendSettled(address,uint256,uint256)"));
    uint256 public constant RELEASED_TOPIC = uint256(keccak256("SpendReleased(address,uint256)"));

    /// @notice Most vaults one group can link. More would only be refused.
    uint256 public constant MAX_MEMBERS = 8;

    enum Status {
        None,
        Reserved, // approved and counted in that day's total
        Refused,
        Closed, // settled or released after approval
        GivenUpFirst // the vault gave it up before the ledger saw the request

    }

    struct Member {
        uint256 chainId;
        address vault;
        uint256 capUsd;
    }

    struct Usage {
        uint64 day;
        uint256 spentUsd;
    }

    struct Reservation {
        Status status;
        uint64 day;
        address group;
        uint256 amountUsd;
    }

    /// @notice Gas the hub gets for each answer, enough for the vault to make the payment or
    /// call (a bridge deposit) that the answer approves.
    uint64 public immutable callbackGasLimit;

    /// @notice Can add hubs until it locks the list.
    address public owner;
    bool public locked;

    mapping(uint256 chainId => address hub) public hubOf;
    uint256[] internal _chainIds;
    mapping(address group => Member[]) internal _members;
    /// @dev keccak256(chainId, vault) => the newest link change seen from that vault.
    mapping(bytes32 vaultKey => uint64) public lastLinkNonce;
    /// @dev keccak256(chainId, vault) => the group the vault is in now, if any.
    mapping(bytes32 vaultKey => address) public groupOf;
    mapping(address group => Usage) internal _usage;
    /// @dev keccak256(chainId, vault, id) => the request's state.
    mapping(bytes32 requestKey => Reservation) public reservations;

    event HubAdded(uint256 indexed chainId, address indexed hub);
    event Locked();
    event MemberSet(address indexed group, uint256 indexed chainId, address indexed vault, uint256 capUsd);
    /// @notice The ledger's answer to one request.
    event Decision(
        address indexed group, uint256 indexed chainId, address indexed vault, uint256 id, uint256 amountUsd, bool approved
    );
    /// @notice The group's total for today and its shared cap, after a request was counted.
    event Total(address indexed group, uint256 spentTodayUsd, uint256 capUsd);
    event Refunded(address indexed group, uint256 indexed chainId, address indexed vault, uint256 id, uint256 amountUsd);

    error NotOwner();
    error ListLocked();
    error HubExists(uint256 chainId);
    error ZeroAddress();
    error GasLimitTooLow();

    /// @param callbackGasLimit_ Gas for each answer on the vault chains, at least 100,000.
    constructor(uint64 callbackGasLimit_) payable ReactivePayer(IReactivePayable(payable(address(SYSTEM)))) {
        if (callbackGasLimit_ < 100_000) revert GasLimitTooLow();
        callbackGasLimit = callbackGasLimit_;
        owner = msg.sender;
    }

    // ------------------------------------------------------------------
    // Set-up: add each chain's hub, then lock
    // ------------------------------------------------------------------

    /// @notice Watch `hub` on `chainId`. Each chain gets one hub, for good.
    function addHub(uint256 chainId, address hub) external {
        if (msg.sender != owner) revert NotOwner();
        if (locked) revert ListLocked();
        if (hub == address(0)) revert ZeroAddress();
        if (hubOf[chainId] != address(0)) revert HubExists(chainId);
        hubOf[chainId] = hub;
        _chainIds.push(chainId);
        SYSTEM.subscribe(chainId, hub, LINKED_TOPIC, REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);
        SYSTEM.subscribe(chainId, hub, REQUESTED_TOPIC, REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);
        SYSTEM.subscribe(chainId, hub, SETTLED_TOPIC, REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);
        SYSTEM.subscribe(chainId, hub, RELEASED_TOPIC, REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE);
        emit HubAdded(chainId, hub);
    }

    /// @notice No more hubs can be added, ever.
    function lock() external {
        if (msg.sender != owner) revert NotOwner();
        locked = true;
        owner = address(0);
        emit Locked();
    }

    // ------------------------------------------------------------------
    // Reading
    // ------------------------------------------------------------------

    function chainIds() external view returns (uint256[] memory) {
        return _chainIds;
    }

    function members(address group) external view returns (Member[] memory) {
        return _members[group];
    }

    /// @notice The group's shared daily cap: the lowest cap among its linked vaults. Zero if none.
    function groupCap(address group) public view returns (uint256 cap) {
        Member[] storage m = _members[group];
        for (uint256 i; i < m.length; ++i) {
            if (cap == 0 || m[i].capUsd < cap) cap = m[i].capUsd;
        }
    }

    /// @notice What the group has used of today's shared budget (UTC day), in dollars with 18 decimals.
    function spentToday(address group) external view returns (uint256) {
        Usage memory u = _usage[group];
        // A day before today means nothing has been counted yet today.
        return u.day < _today() ? 0 : u.spentUsd;
    }

    function requestKey(uint256 chainId, address vault, uint256 id) public pure returns (bytes32) {
        return keccak256(abi.encode(chainId, vault, id));
    }

    // ------------------------------------------------------------------
    // Reactive entry point
    // ------------------------------------------------------------------

    /// @notice Called by Reactive's system contract with each log from a watched hub.
    /// @dev Never reverts on a log it doesn't expect: it just ignores it.
    function react(LogRecord calldata log) external onlyServiceProvider {
        if (log.contractAddress == address(0) || hubOf[log.chainId] != log.contractAddress) return;
        uint256 t = log.topic0;
        if (t == REQUESTED_TOPIC) {
            if (log.opCode != 4 || log.data.length != 96) return;
            (uint256 amountUsd, uint256 capUsd, uint64 linkNonce) = abi.decode(log.data, (uint256, uint256, uint64));
            address group = _addr(log.topic1);
            address vault = _addr(log.topic2);
            _setMember(group, log.chainId, vault, capUsd, linkNonce);
            _reserve(group, log.chainId, vault, log.topic3, amountUsd);
        } else if (t == LINKED_TOPIC) {
            if (log.opCode != 3 || log.data.length != 64) return;
            (uint256 capUsd, uint64 linkNonce) = abi.decode(log.data, (uint256, uint64));
            _setMember(_addr(log.topic1), log.chainId, _addr(log.topic2), capUsd, linkNonce);
        } else if (t == SETTLED_TOPIC) {
            if (log.opCode != 3 || log.data.length != 32) return;
            _settle(log.chainId, _addr(log.topic1), log.topic2, abi.decode(log.data, (uint256)));
        } else if (t == RELEASED_TOPIC) {
            if (log.opCode != 3) return;
            _release(log.chainId, _addr(log.topic1), log.topic2);
        }
    }

    // ------------------------------------------------------------------
    // Internal
    // ------------------------------------------------------------------

    /// @dev Applies a vault's link state if it is newer than what the ledger has seen. A cap of
    /// zero takes the vault out of its group. A vault is in one group at most: if its owner
    /// wallet changed and it linked again, it leaves the old group first.
    function _setMember(address group, uint256 chainId, address vault, uint256 capUsd, uint64 linkNonce) internal {
        bytes32 key = keccak256(abi.encode(chainId, vault));
        if (linkNonce <= lastLinkNonce[key]) return;
        lastLinkNonce[key] = linkNonce;

        address current = groupOf[key];
        if (current != address(0) && (current != group || capUsd == 0)) {
            _removeMember(current, chainId, vault);
            delete groupOf[key];
        }
        if (capUsd == 0) return;

        Member[] storage m = _members[group];
        for (uint256 i; i < m.length; ++i) {
            if (m[i].chainId == chainId && m[i].vault == vault) {
                m[i].capUsd = capUsd;
                emit MemberSet(group, chainId, vault, capUsd);
                return;
            }
        }
        if (m.length >= MAX_MEMBERS) return; // its requests are refused
        _members[group].push(Member({chainId: chainId, vault: vault, capUsd: capUsd}));
        groupOf[key] = group;
        emit MemberSet(group, chainId, vault, capUsd);
    }

    function _removeMember(address group, uint256 chainId, address vault) internal {
        Member[] storage m = _members[group];
        uint256 n = m.length;
        for (uint256 i; i < n; ++i) {
            if (m[i].chainId == chainId && m[i].vault == vault) {
                m[i] = m[n - 1];
                m.pop();
                emit MemberSet(group, chainId, vault, 0);
                return;
            }
        }
    }

    function _isMember(address group, uint256 chainId, address vault) internal view returns (bool) {
        Member[] storage m = _members[group];
        for (uint256 i; i < m.length; ++i) {
            if (m[i].chainId == chainId && m[i].vault == vault) return true;
        }
        return false;
    }

    function _reserve(address group, uint256 chainId, address vault, uint256 id, uint256 amountUsd) internal {
        Reservation storage r = reservations[requestKey(chainId, vault, id)];
        if (r.status == Status.GivenUpFirst) {
            // The vault already gave up on this request, so it no longer waits for an answer.
            r.status = Status.Closed;
            return;
        }
        if (r.status != Status.None) return; // seen before

        bool approved = _isMember(group, chainId, vault) && _count(group, amountUsd);
        if (approved) {
            r.status = Status.Reserved;
            r.day = _today();
            r.group = group;
            r.amountUsd = amountUsd;
        } else {
            r.status = Status.Refused;
        }
        emit Decision(group, chainId, vault, id, amountUsd, approved);

        SYSTEM.requestCallbackV_1_0(
            IReactiveSystem.CallbackConfiguration_V_1_0({
                chainId: chainId,
                recipient: hubOf[chainId],
                gasLimit: callbackGasLimit,
                // Reactive writes this contract's address over the first argument.
                payload: abi.encodeCall(ISharedBudgetHub.decide, (address(0), vault, id, approved))
            })
        );
    }

    /// @dev Adds `amountUsd` to the group's total for today if it fits under the shared cap.
    function _count(address group, uint256 amountUsd) internal returns (bool) {
        Usage storage u = _usage[group];
        uint64 day = _today();
        if (u.day != day) {
            u.day = day;
            u.spentUsd = 0;
        }
        uint256 cap = groupCap(group);
        bool fits = amountUsd != 0 && amountUsd <= cap && u.spentUsd <= cap - amountUsd;
        if (fits) u.spentUsd += amountUsd;
        emit Total(group, u.spentUsd, cap);
        return fits;
    }

    function _settle(uint256 chainId, address vault, uint256 id, uint256 spentUsd) internal {
        Reservation storage r = reservations[requestKey(chainId, vault, id)];
        if (r.status != Status.Reserved) return;
        r.status = Status.Closed;
        if (spentUsd < r.amountUsd) _refund(r, chainId, vault, id, r.amountUsd - spentUsd);
    }

    function _release(uint256 chainId, address vault, uint256 id) internal {
        Reservation storage r = reservations[requestKey(chainId, vault, id)];
        if (r.status == Status.None) {
            r.status = Status.GivenUpFirst;
        } else if (r.status == Status.Reserved) {
            r.status = Status.Closed;
            _refund(r, chainId, vault, id, r.amountUsd);
        }
    }

    /// @dev Gives an amount back to the day it was counted in. Once that day is over its total
    /// no longer matters, so nothing changes.
    function _refund(Reservation storage r, uint256 chainId, address vault, uint256 id, uint256 amountUsd) internal {
        Usage storage u = _usage[r.group];
        if (u.day != r.day) return;
        u.spentUsd = amountUsd >= u.spentUsd ? 0 : u.spentUsd - amountUsd;
        emit Refunded(r.group, chainId, vault, id, amountUsd);
    }

    function _today() internal view returns (uint64) {
        return uint64(block.timestamp / 1 days);
    }

    function _addr(uint256 topic) internal pure returns (address) {
        return address(uint160(topic));
    }
}
