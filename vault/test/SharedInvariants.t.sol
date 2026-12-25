// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AgentBudgetVault} from "../contracts/AgentBudgetVault.sol";
import {IPqVerifier} from "../contracts/IPqVerifier.sol";
import {IReactivePayable} from "../contracts/shared/ISharedBudget.sol";
import {SharedAgentBudgetVault} from "../contracts/shared/SharedAgentBudgetVault.sol";
import {SharedBudgetHub} from "../contracts/shared/SharedBudgetHub.sol";
import {SharedBudgetVaultFactory} from "../contracts/shared/SharedBudgetVaultFactory.sol";
import {TestBase} from "./utils/TestBase.sol";
import {MockToken, MockPqVerifier} from "./mocks/Mocks.sol";

/// Random steps for one shared-budget vault. The handler plays the hub's answers itself (yes or
/// no from the ledger), so no Reactive relay is needed and Medusa can run it too. The agent asks
/// for payments while linked; the owner lowers the cap and unlinks; anyone gives up stale
/// requests; and, once unlinked, the agent pays directly.
contract SharedHandler is TestBase {
    uint256 public constant PER_PAYMENT = 400e6;
    uint256 public constant PER_DAY = 600e6;

    SharedAgentBudgetVault public immutable vault;
    SharedBudgetHub public immutable hub;
    MockToken public immutable usdc;
    MockPqVerifier public immutable pq;
    address public immutable owner;
    address public immutable agent;
    address public immutable alice;
    bytes internal pqKey;

    string public broken;
    uint256 public calls;
    uint256[] internal _ids;

    bool internal _unlinkQueued;
    uint256 internal _unlinkNonce;
    uint256 internal _unlinkQueuedAt;

    /// Direct payments in the current block since the cap last changed or the vault unlinked.
    uint256 internal _blockAt;
    uint256 internal _paidThisBlock;

    constructor(
        SharedAgentBudgetVault vault_,
        SharedBudgetHub hub_,
        MockToken usdc_,
        MockPqVerifier pq_,
        address owner_,
        address agent_,
        address alice_,
        bytes memory pqKey_
    ) {
        vault = vault_;
        hub = hub_;
        usdc = usdc_;
        pq = pq_;
        owner = owner_;
        agent = agent_;
        alice = alice_;
        pqKey = pqKey_;
    }

    function _breaks(string memory what) internal {
        if (bytes(broken).length == 0) broken = what;
    }

    function _wait(uint256 dt) internal {
        vm.warp(block.timestamp + bound(dt, 0, 18 hours));
    }

    function _act(bytes memory action) internal returns (uint256 n) {
        n = vault.nonce();
        bytes memory sig = pq.sign(pqKey, abi.encodePacked(vault.actionDigest(action, n)), vault.PQ_CONTEXT());
        vm.prank(owner);
        vault.ownerAction(action, pqKey, sig);
    }

    /// Starts a fresh count when the block moves on.
    function _block() internal {
        if (block.timestamp != _blockAt) {
            _blockAt = block.timestamp;
            _paidThisBlock = 0;
        }
    }

    // ---------------- the agent ----------------

    function agentRequests(uint256 amount, uint256 dt) external {
        calls++;
        _wait(dt);
        amount = bound(amount, 1, PER_PAYMENT);
        vm.prank(agent);
        try vault.requestSharedPay(address(usdc), alice, amount) returns (uint256 id) {
            _ids.push(id);
        } catch {}
    }

    /// Once unlinked, the agent pays directly. In one block, with no time to refill, it can never
    /// pay more than the daily cap, however many requests it gives up in between.
    function agentPaysDirectly(uint256 amount) external {
        calls++;
        _block();
        amount = bound(amount, 1, PER_PAYMENT);
        vm.prank(agent);
        try vault.pay(address(usdc), alice, amount) {
            _paidThisBlock += amount;
            (, uint128 perDay) = vault.limits(agent, address(usdc));
            if (_paidThisBlock > perDay) _breaks("the agent paid more than the daily cap in one block");
        } catch {}
    }

    /// The attack from the Dec 25 audit, in one transaction: pay what's left, give up a stale
    /// request, and repeat for every request still waiting.
    function agentPaysAndGivesUpInTurn() external {
        calls++;
        _block();
        for (uint256 i; i < _ids.length; ++i) {
            _payWhatsLeft();
            try vault.expireSharedSpend(_ids[i]) {} catch {}
        }
        _payWhatsLeft();
    }

    function _payWhatsLeft() internal {
        uint256 left = vault.available(agent, address(usdc));
        (uint128 perPayment, uint128 perDay) = vault.limits(agent, address(usdc));
        if (left > perPayment) left = perPayment;
        if (left == 0) return;
        vm.prank(agent);
        try vault.pay(address(usdc), alice, left) {
            _paidThisBlock += left;
            if (_paidThisBlock > perDay) _breaks("the agent paid more than the daily cap in one block");
        } catch {}
    }

    // ---------------- the ledger's answers, through the hub ----------------

    function ledgerAnswers(uint256 which, bool approved, uint256 dt) external {
        calls++;
        if (_ids.length == 0) return;
        _wait(bound(dt, 0, 2 hours));
        vm.prank(address(hub));
        vault.sharedDecision(_ids[which % _ids.length], approved);
    }

    function anyoneGivesUpARequest(uint256 which) external {
        calls++;
        if (_ids.length == 0) return;
        try vault.expireSharedSpend(_ids[which % _ids.length]) {} catch {}
    }

    // ---------------- the owner ----------------

    function ownerLowersTheCap(uint256 perDay) external {
        calls++;
        (uint128 curPayment, uint128 curDay) = vault.limits(agent, address(usdc));
        if (curDay <= 1) return;
        perDay = bound(perDay, 1, curDay - 1);
        uint256 perPayment = perDay < curPayment ? perDay : curPayment;
        _act(abi.encodeCall(AgentBudgetVault.setTokenLimit, (agent, address(usdc), uint128(perPayment), uint128(perDay))));
        _blockAt = block.timestamp;
        _paidThisBlock = 0;
    }

    function ownerQueuesTheUnlink() external {
        calls++;
        if (_unlinkQueued || vault.sharedCapUsd() == 0) return;
        _unlinkNonce = _act(abi.encodeCall(SharedAgentBudgetVault.setSharedBudget, (0)));
        _unlinkQueued = true;
        _unlinkQueuedAt = block.timestamp;
    }

    /// Runs the waiting unlink, moving time on to when it may run if needed.
    function anyoneRunsTheUnlink() external {
        calls++;
        if (!_unlinkQueued) return;
        uint256 eta = _unlinkQueuedAt + 48 hours;
        if (block.timestamp < eta) vm.warp(eta);
        _unlinkQueued = false;
        try vault.executeQueued(_unlinkNonce, abi.encodeCall(SharedAgentBudgetVault.setSharedBudget, (0))) {
            _blockAt = block.timestamp;
            _paidThisBlock = 0;
        } catch {}
    }

    function waitALittle(uint256 dt) external {
        calls++;
        vm.warp(block.timestamp + bound(dt, 1, 1 hours));
    }
}

contract SharedInvariantsTest is TestBase {
    uint256 constant START = 1_800_000_000;
    address constant OWNER = address(0xA11CE);
    address constant AGENT = address(0xA6E47);
    address constant ALICE = address(0xA1);

    SharedHandler public handler;
    SharedAgentBudgetVault vault;
    MockToken usdc;
    uint256 startBalance;
    uint256 startTime;

    function setUp() public {
        // Never move time back: under Medusa, the vault target is deployed first and its rules
        // measure time from its own start.
        if (block.timestamp < START) vm.warp(START);
        bytes memory pqKey = bytes("owner ML-DSA-44 public key (stand-in)");
        MockPqVerifier pq = new MockPqVerifier();
        usdc = new MockToken("USD", "USD");
        SharedBudgetHub hub = new SharedBudgetHub(IReactivePayable(payable(address(0xCA11A))), address(0x1ED6E2));
        address[] memory tokens = new address[](1);
        tokens[0] = address(usdc);
        SharedBudgetVaultFactory f =
            new SharedBudgetVaultFactory(IPqVerifier(address(pq)), 0, new address[](0), address(hub), tokens);
        hub.bindFactory(f);

        bytes[] memory setup = new bytes[](4);
        setup[0] = abi.encodeCall(AgentBudgetVault.setAgent, (AGENT, uint64(START + 3650 days)));
        setup[1] = abi.encodeCall(AgentBudgetVault.setTokenLimit, (AGENT, address(usdc), uint128(400e6), uint128(600e6)));
        setup[2] = abi.encodeCall(AgentBudgetVault.setRecipientAllowed, (ALICE, true));
        setup[3] = abi.encodeCall(SharedAgentBudgetVault.setSharedBudget, (500e18));
        vm.prank(OWNER);
        vault = SharedAgentBudgetVault(f.createVaultWithSetup(keccak256(pqKey), OWNER, address(0), setup));
        usdc.mint(address(vault), 1_000_000e6);

        handler = new SharedHandler(vault, hub, usdc, pq, OWNER, AGENT, ALICE, pqKey);
        startBalance = usdc.balanceOf(address(vault));
        startTime = block.timestamp;
    }

    function targetContracts() public view returns (address[] memory targets) {
        targets = new address[](1);
        targets[0] = address(handler);
    }

    /// In one block, giving up stale requests never lets the agent pay past its daily cap.
    function invariant_staleRequestsNeverBeatTheCap() public view {
        string memory what = handler.broken();
        require(bytes(what).length == 0, what);
    }

    /// Over any run, the vault loses at most one daily cap plus what refilled since the start,
    /// whether paid through the shared budget or directly.
    function invariant_sharedSpendingNeverBeatsTheRefillingCap() public view {
        uint256 out = startBalance - usdc.balanceOf(address(vault));
        uint256 allowed = 600e6 + ((block.timestamp - startTime) * 600e6) / 1 days;
        assertTrue(out <= allowed, "spent more than the cap allows");
    }

    /// Money only ever leaves for the approved recipient.
    function invariant_sharedMoneyOnlyReachesAlice() public view {
        assertEq(usdc.balanceOf(address(vault)) + usdc.balanceOf(ALICE), startBalance, "tokens went somewhere else");
    }
}
