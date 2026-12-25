// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AgentBudgetVault} from "../contracts/AgentBudgetVault.sol";
import {TestBase} from "./utils/TestBase.sol";
import {MockToken, MockRouter, RefundingRouter, MockPqVerifier} from "./mocks/Mocks.sol";
import {VaultFixture} from "./AgentBudgetVault.t.sol";

/// The test runner calls this contract's functions in random order with random inputs. It plays
/// the agent spending, the owner tightening limits, and an attacker trying everything else.
/// Whenever an attack goes through, `broken` records it.
contract VaultHandler is TestBase {
    AgentBudgetVault public immutable vault;
    MockToken public immutable usdc;
    MockRouter public immutable router;
    RefundingRouter public immutable refunder;
    MockPqVerifier public immutable pq;
    address public immutable owner;
    address public immutable agent;
    address public immutable alice;
    address public immutable mallory;
    bytes internal pqKey;

    string public broken;
    uint256 public calls;
    uint256 public payments;
    /// Revoke tracking: when the agent was revoked, and the waiting extensions queued before it.
    uint256 public revokedAt;
    bytes[] internal _extensions;
    uint256[] internal _extensionNonces;
    uint256[] internal _extensionQueuedAt;

    constructor(
        AgentBudgetVault vault_,
        MockToken usdc_,
        MockRouter router_,
        RefundingRouter refunder_,
        MockPqVerifier pq_,
        address owner_,
        address agent_,
        address alice_,
        address mallory_,
        bytes memory pqKey_
    ) {
        vault = vault_;
        usdc = usdc_;
        router = router_;
        refunder = refunder_;
        pq = pq_;
        owner = owner_;
        agent = agent_;
        alice = alice_;
        mallory = mallory_;
        pqKey = pqKey_;
    }

    function _breaks(string memory what) internal {
        if (bytes(broken).length == 0) broken = what;
    }

    function _wait(uint256 dt) internal {
        vm.warp(block.timestamp + bound(dt, 0, 30 minutes));
    }

    // ---------------- the agent, spending normally ----------------

    function agentPays(uint256 amount, uint256 dt) external {
        calls++;
        _wait(dt);
        amount = bound(amount, 1, 150e6);
        uint256 left = vault.available(agent, address(usdc));
        vm.prank(agent);
        try vault.pay(address(usdc), alice, amount) {
            payments++;
            if (amount > left) _breaks("the agent paid more than was left in today's budget");
        } catch {}
    }

    function agentBridges(uint256 amount, uint256 dt, uint256 kind) external {
        calls++;
        _wait(dt);
        amount = bound(amount, 1, 150e6);
        address target;
        bytes memory data;
        if (kind % 3 == 0) {
            target = address(router);
            data = abi.encodeCall(MockRouter.bridge, (address(usdc), amount, alice));
        } else if (kind % 3 == 1) {
            target = address(router);
            data = abi.encodeCall(MockRouter.bridgeHalf, (address(usdc), amount, alice));
        } else {
            target = address(refunder);
            data = abi.encodeCall(RefundingRouter.bridge, (address(usdc), amount, alice));
        }
        uint256 left = vault.available(agent, address(usdc));
        vm.prank(agent);
        try vault.execute(address(usdc), amount, target, data, bytes32(0)) {
            payments++;
            if (amount > left) _breaks("the agent sent more than was left in today's budget");
        } catch {}
    }

    // ---------------- the owner, tightening ----------------

    function ownerLowersCaps(uint256 perPayment, uint256 perDay) external {
        calls++;
        (uint128 curPayment, uint128 curDay) = vault.limits(agent, address(usdc));
        if (curDay == 0) return;
        perDay = bound(perDay, 1, curDay);
        perPayment = bound(perPayment, 1, perDay < curPayment ? perDay : curPayment);
        bytes memory action =
            abi.encodeCall(AgentBudgetVault.setTokenLimit, (agent, address(usdc), uint128(perPayment), uint128(perDay)));
        bytes memory sig = pq.sign(pqKey, abi.encodePacked(vault.actionDigest(action, vault.nonce())), vault.PQ_CONTEXT());
        vm.prank(owner);
        vault.ownerAction(action, pqKey, sig);
    }

    /// The owner asks to raise a cap. It must not take effect, and running it early must fail.
    function ownerRaisesCapAndTriesToSkipTheWait(uint256 newCap) external {
        calls++;
        newCap = bound(newCap, 1_000e6, 1_000_000e6);
        bytes memory action =
            abi.encodeCall(AgentBudgetVault.setTokenLimit, (agent, address(usdc), uint128(newCap), uint128(newCap)));
        uint256 n = vault.nonce();
        bytes memory sig = pq.sign(pqKey, abi.encodePacked(vault.actionDigest(action, n)), vault.PQ_CONTEXT());
        vm.prank(owner);
        vault.ownerAction(action, pqKey, sig);
        try vault.executeQueued(n, action) {
            _breaks("a raised cap ran without the 48-hour wait");
        } catch {}
    }

    // ---------------- the owner, revoking ----------------

    /// The owner asks to extend the agent. It waits 48 hours like any loosening change.
    function ownerQueuesExtension(uint256 days_) external {
        calls++;
        uint64 expiry = uint64(block.timestamp + bound(days_, 31, 365) * 1 days);
        bytes memory action = abi.encodeCall(AgentBudgetVault.setAgent, (agent, expiry));
        uint256 n = vault.nonce();
        bytes memory sig = pq.sign(pqKey, abi.encodePacked(vault.actionDigest(action, n)), vault.PQ_CONTEXT());
        vm.prank(owner);
        if (vault.ownerAction(action, pqKey, sig) == bytes32(0)) return; // a shortening runs at once
        _extensions.push(action);
        _extensionNonces.push(n);
        _extensionQueuedAt.push(block.timestamp);
    }

    function ownerRevokesTheAgent() external {
        calls++;
        vm.prank(owner);
        vault.revokeAgentNow(agent);
        revokedAt = block.timestamp;
    }

    /// Anyone runs a waiting extension once its 48 hours have passed. One queued at or before
    /// the revoke must never bring the agent back.
    function anyoneRunsAWaitingExtension(uint256 which) external {
        calls++;
        if (_extensions.length == 0) return;
        uint256 i = bound(which, 0, _extensions.length - 1);
        vm.warp(block.timestamp + 48 hours);
        try vault.executeQueued(_extensionNonces[i], _extensions[i]) {
            if (revokedAt != 0 && _extensionQueuedAt[i] <= revokedAt) {
                _breaks("a revoked agent came back through an extension queued before the revoke");
            }
        } catch {}
        // Either way it can't run again.
        _extensions[i] = _extensions[_extensions.length - 1];
        _extensionNonces[i] = _extensionNonces[_extensions.length - 1];
        _extensionQueuedAt[i] = _extensionQueuedAt[_extensions.length - 1];
        _extensions.pop();
        _extensionNonces.pop();
        _extensionQueuedAt.pop();
    }

    // ---------------- attacks ----------------

    function strangerPays(uint256 amount) external {
        calls++;
        vm.prank(mallory);
        try vault.pay(address(usdc), mallory, bound(amount, 1, 150e6)) {
            _breaks("a stranger spent from the vault");
        } catch {}
    }

    /// The owner's wallet, the agent or a stranger tries to give an agent a budget through the
    /// one-time setup, skipping the 48-hour wait. Only the factory may, at creation.
    function attackerRunsSetup(uint256 who, uint256 cap) external {
        calls++;
        address[3] memory callers = [owner, agent, mallory];
        bytes[] memory a = new bytes[](2);
        a[0] = abi.encodeCall(AgentBudgetVault.setAgent, (mallory, uint64(block.timestamp + 1 days)));
        a[1] = abi.encodeCall(AgentBudgetVault.setTokenLimit, (agent, address(usdc), uint128(bound(cap, 1, 1e12)), 1e12));
        vm.prank(callers[who % 3]);
        try vault.initialSetup(a) {
            _breaks("someone ran the one-time setup on a live vault");
        } catch {}
    }

    function agentPaysUnknownWallet(uint256 amount) external {
        calls++;
        vm.prank(agent);
        try vault.pay(address(usdc), mallory, bound(amount, 1, 150e6)) {
            _breaks("the agent paid a wallet that isn't on the list");
        } catch {}
    }

    function agentCallsTheToken(uint256 amount) external {
        calls++;
        amount = bound(amount, 1, 150e6);
        bytes memory data = abi.encodeCall(usdc.transfer, (mallory, amount));
        vm.prank(agent);
        try vault.execute(address(usdc), amount, address(usdc), data, bytes32(0)) {
            _breaks("the agent called the token directly");
        } catch {}
    }

    function agentChangesItsOwnLimits(uint256 cap) external {
        calls++;
        vm.prank(agent);
        try vault.setTokenLimit(agent, address(usdc), uint128(cap), uint128(cap)) {
            _breaks("the agent changed its own limits");
        } catch {}
    }

    function attackerSendsOwnerAction(uint256 which, bytes calldata sig) external {
        calls++;
        bytes memory action = _attackAction(which);
        vm.prank(mallory);
        try vault.ownerAction(action, pqKey, sig) {
            _breaks("someone other than the owner ran an owner action");
        } catch {}
    }

    function stolenWalletWithoutPqKey(uint256 which, bytes calldata sig) external {
        calls++;
        bytes memory action = _attackAction(which);
        vm.prank(owner);
        try vault.ownerAction(action, pqKey, sig) returns (bytes32) {
            _breaks("the owner's wallet acted without a valid post-quantum signature");
        } catch {}
    }

    function stolenWalletWithItsOwnPqKey(uint256 which) external {
        calls++;
        bytes memory fakeKey = bytes("attacker key");
        bytes memory action = _attackAction(which);
        bytes memory sig =
            pq.sign(fakeKey, abi.encodePacked(vault.actionDigest(action, vault.nonce())), vault.PQ_CONTEXT());
        vm.prank(owner);
        try vault.ownerAction(action, fakeKey, sig) returns (bytes32) {
            _breaks("the owner's wallet acted with someone else's post-quantum key");
        } catch {}
    }

    function _attackAction(uint256 which) internal view returns (bytes memory) {
        uint256 w = which % 5;
        if (w == 0) return abi.encodeCall(AgentBudgetVault.withdraw, (address(usdc), 1e6));
        if (w == 1) return abi.encodeCall(AgentBudgetVault.setWithdrawTo, (mallory));
        if (w == 2) return abi.encodeCall(AgentBudgetVault.setRecipientAllowed, (mallory, true));
        if (w == 3) return abi.encodeCall(AgentBudgetVault.setOwner, (mallory));
        return abi.encodeCall(AgentBudgetVault.setTokenLimit, (agent, address(usdc), 1e12, 1e12));
    }
}

contract VaultInvariantsTest is VaultFixture {
    VaultHandler public handler;
    RefundingRouter refunder;
    uint256 startBalance;
    uint256 startTime;

    function setUp() public override {
        super.setUp();
        refunder = new RefundingRouter();
        _actAndWait(
            abi.encodeCall(AgentBudgetVault.setCallAllowed, (address(refunder), RefundingRouter.bridge.selector, true))
        );
        handler = new VaultHandler(vault, usdc, router, refunder, pq, owner, agent, alice, mallory, PQ_KEY);
        startBalance = usdc.balanceOf(address(vault));
        startTime = block.timestamp;
    }

    /// Only the handler is called, so every step goes through the roles above.
    function targetContracts() public view returns (address[] memory targets) {
        targets = new address[](1);
        targets[0] = address(handler);
    }

    function invariant_noAttackEverWorks() public view {
        string memory what = handler.broken();
        require(bytes(what).length == 0, what);
    }

    /// Over any run, the vault loses at most one daily cap plus what refilled since the start.
    function invariant_spendingNeverBeatsTheRefillingCap() public view {
        uint256 out = startBalance - usdc.balanceOf(address(vault));
        uint256 allowed = PER_DAY + ((block.timestamp - startTime) * PER_DAY) / 1 days;
        assertTrue(out <= allowed, "spent more than the cap allows");
    }

    function invariant_capsNeverGoUpWithoutTheWait() public view {
        (uint128 perPayment, uint128 perDay) = vault.limits(agent, address(usdc));
        assertTrue(perPayment <= PER_PAYMENT && perDay <= PER_DAY, "a cap went up");
    }

    function invariant_ownerSettingsNeverChange() public view {
        assertEq(vault.owner(), owner, "owner");
        assertEq(vault.withdrawTo(), withdrawTo, "withdraw wallet");
        assertEq(vault.guardian(), guardian, "guardian");
        assertTrue(vault.pqKeyHash() == keccak256(PQ_KEY), "post-quantum key");
        assertTrue(!vault.allowedRecipients(mallory), "attacker added as recipient");
    }

    function invariant_moneyOnlyReachesApprovedPlaces() public view {
        assertEq(usdc.balanceOf(mallory), 0, "attacker got money");
        assertEq(usdc.balanceOf(withdrawTo), 0, "withdrawal without the owner");
        assertEq(
            usdc.balanceOf(address(vault)) + usdc.balanceOf(alice) + usdc.balanceOf(address(router))
                + usdc.balanceOf(address(refunder)),
            startBalance,
            "tokens went somewhere unexpected"
        );
    }

    function invariant_noApprovalIsLeftBehind() public view {
        assertEq(usdc.allowance(address(vault), address(router)), 0, "router approval");
        assertEq(usdc.allowance(address(vault), address(refunder)), 0, "refunder approval");
    }
}
