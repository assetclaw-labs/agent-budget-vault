// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AgentBudgetVault} from "../contracts/AgentBudgetVault.sol";
import {IPqVerifier} from "../contracts/IPqVerifier.sol";
import {IReactivePayable, IReactiveSystem, LogRecord} from "../contracts/shared/ISharedBudget.sol";
import {ReactivePayer} from "../contracts/shared/ReactivePayer.sol";
import {SharedAgentBudgetVault} from "../contracts/shared/SharedAgentBudgetVault.sol";
import {SharedBudgetHub} from "../contracts/shared/SharedBudgetHub.sol";
import {SharedBudgetLedger} from "../contracts/shared/SharedBudgetLedger.sol";
import {SharedBudgetVaultFactory} from "../contracts/shared/SharedBudgetVaultFactory.sol";
import {TestBase, Vm} from "./utils/TestBase.sol";
import {MockToken, MockTokenDec, MockRouter, MockPqVerifier} from "./mocks/Mocks.sol";

/// Stands in for Reactive Network's system contract at 0x8888...8888: records subscriptions and
/// callback requests, so the tests can deliver the callbacks the way Reactive would.
contract MockReactiveSystem {
    struct Callback {
        uint256 chainId;
        address recipient;
        uint64 gasLimit;
        bytes payload;
    }

    Callback[] internal _callbacks;
    uint256 public subscriptions;

    receive() external payable {}

    function debt(address) external pure returns (uint256) {
        return 0;
    }

    function subscribe(uint256, address, uint256, uint256, uint256, uint256) external {
        subscriptions++;
    }

    function unsubscribe(uint256, address, uint256, uint256, uint256, uint256) external {}

    function requestCallbackV_1_0(IReactiveSystem.CallbackConfiguration_V_1_0 memory c) external {
        _callbacks.push(Callback(c.chainId, c.recipient, c.gasLimit, c.payload));
    }

    function callbackCount() external view returns (uint256) {
        return _callbacks.length;
    }

    function callbackAt(uint256 i) external view returns (Callback memory) {
        return _callbacks[i];
    }
}

/// Two "chains" in one test EVM: vault A on Base Sepolia's id with a 6-decimal dollar token and
/// vault B on Ethereum Sepolia's id with an 18-decimal one, the same owner on both, and the
/// ledger in between. The helper _relay() plays Reactive Network: it hands each hub log to the
/// ledger and delivers the callbacks the ledger asked for, through each chain's proxy.
abstract contract SharedFixture is TestBase {
    address constant SYS = 0x8888888888888888888888888888888888888888;
    uint256 constant CHAIN_A = 84532;
    uint256 constant CHAIN_B = 11155111;
    uint256 constant START = 1_800_000_000; // a Friday, 08:00 UTC
    uint256 constant SHARED_CAP = 500e18; // $500 a day across both vaults

    address owner = address(0xA11CE);
    address agent = address(0xA6E47);
    address alice = address(0xA1);
    address proxyA = address(0xCA11A);
    address proxyB = address(0xCA11B);

    bytes PQ_KEY = bytes("owner ML-DSA-44 public key (stand-in)");

    MockPqVerifier pq;
    MockReactiveSystem sys;
    SharedBudgetLedger ledger;
    SharedBudgetHub hubA;
    SharedBudgetHub hubB;
    SharedBudgetVaultFactory factoryA;
    SharedBudgetVaultFactory factoryB;
    SharedAgentBudgetVault vaultA;
    SharedAgentBudgetVault vaultB;
    MockToken usdA; // 6 decimals
    MockTokenDec usdB; // 18 decimals
    MockToken other;
    MockRouter router;

    uint256 delivered; // callbacks already delivered

    function setUp() public virtual {
        vm.warp(START);
        vm.etch(SYS, address(new MockReactiveSystem()).code);
        sys = MockReactiveSystem(payable(SYS));

        pq = new MockPqVerifier();
        usdA = new MockToken("USD A", "USDA");
        usdB = new MockTokenDec(18);
        other = new MockToken("Other", "OTH");
        router = new MockRouter();

        ledger = new SharedBudgetLedger(2_000_000);
        (hubA, factoryA) = _chain(proxyA, address(usdA));
        (hubB, factoryB) = _chain(proxyB, address(usdB));
        ledger.addHub(CHAIN_A, address(hubA));
        ledger.addHub(CHAIN_B, address(hubB));
        ledger.lock();

        vm.recordLogs();
        vaultA = _vault(factoryA, address(usdA), 1e6);
        vaultB = _vault(factoryB, address(usdB), 1e18);
        usdA.mint(address(vaultA), 2_000e6);
        usdB.mint(address(vaultB), 2_000e18);
        _relay(); // the ledger learns both links
    }

    function _chain(address proxy, address token) internal returns (SharedBudgetHub hub, SharedBudgetVaultFactory f) {
        hub = new SharedBudgetHub(IReactivePayable(payable(proxy)), address(ledger));
        address[] memory tokens = new address[](1);
        tokens[0] = token;
        f = new SharedBudgetVaultFactory(IPqVerifier(address(pq)), 0, new address[](0), address(hub), tokens);
        hub.bindFactory(f);
    }

    /// The owner's vault on one chain, linked from creation: $400 a payment, $600 a day of its
    /// own, and the shared $500 a day.
    function _vault(SharedBudgetVaultFactory f, address token, uint256 unit) internal returns (SharedAgentBudgetVault v) {
        bytes[] memory setup = new bytes[](7);
        setup[0] = abi.encodeCall(AgentBudgetVault.setAgent, (agent, uint64(START + 60 days)));
        setup[1] = abi.encodeCall(AgentBudgetVault.setTokenLimit, (agent, token, uint128(400 * unit), uint128(600 * unit)));
        setup[2] = abi.encodeCall(AgentBudgetVault.setRecipientAllowed, (alice, true));
        setup[3] = abi.encodeCall(AgentBudgetVault.setCallAllowed, (address(router), MockRouter.bridge.selector, true));
        setup[4] = abi.encodeCall(AgentBudgetVault.setCallAllowed, (address(router), MockRouter.bridgeHalf.selector, true));
        setup[5] = abi.encodeCall(AgentBudgetVault.setCallAllowed, (address(router), MockRouter.fail.selector, true));
        setup[6] = abi.encodeCall(SharedAgentBudgetVault.setSharedBudget, (SHARED_CAP));
        vm.prank(owner);
        v = SharedAgentBudgetVault(f.createVaultWithSetup(keccak256(PQ_KEY), owner, address(0), setup));
    }

    // ---------------- playing Reactive Network ----------------

    function _relay() internal {
        _relay(false);
    }

    /// Hands every hub log recorded since the last call to the ledger (in order, or newest
    /// first when `reversed`), then delivers the callbacks, and repeats while there is more.
    function _relay(bool reversed) internal {
        for (uint256 round; round < 6; ++round) {
            Vm.Log[] memory logs = vm.getRecordedLogs();
            for (uint256 k; k < logs.length; ++k) {
                _feed(logs[reversed ? logs.length - 1 - k : k]);
            }
            uint256 n = sys.callbackCount();
            if (logs.length == 0 && n == delivered) return;
            for (; delivered < n; ++delivered) {
                _deliver(sys.callbackAt(delivered));
            }
        }
    }

    function _feed(Vm.Log memory l) internal {
        uint256 chainId;
        if (l.emitter == address(hubA)) chainId = CHAIN_A;
        else if (l.emitter == address(hubB)) chainId = CHAIN_B;
        else return;
        vm.prank(SYS);
        ledger.react(_record(chainId, l));
    }

    function _record(uint256 chainId, Vm.Log memory l) internal pure returns (LogRecord memory r) {
        uint256[4] memory t;
        for (uint256 i; i < l.topics.length; ++i) {
            t[i] = uint256(l.topics[i]);
        }
        r = LogRecord({
            chainId: chainId,
            contractAddress: l.emitter,
            topic0: t[0],
            topic1: t[1],
            topic2: t[2],
            topic3: t[3],
            data: l.data,
            blockNumber: 1,
            opCode: l.topics.length,
            blockHash: 0,
            txHash: 0,
            logIndex: 0
        });
    }

    /// Delivers one callback as Reactive's proxy would: the ledger's address over the payload's
    /// first argument, sent by that chain's proxy, with the gas the ledger asked for.
    function _deliver(MockReactiveSystem.Callback memory c) internal {
        bytes memory p = c.payload;
        address sender = address(ledger);
        assembly ("memory-safe") {
            mstore(add(p, 36), sender)
        }
        vm.prank(c.chainId == CHAIN_A ? proxyA : proxyB);
        (bool ok,) = c.recipient.call{gas: c.gasLimit}(p);
        require(ok, "callback reverted");
    }

    // ---------------- owner actions ----------------

    function _act(SharedAgentBudgetVault v, bytes memory action) internal returns (bytes32) {
        bytes memory sig = pq.sign(PQ_KEY, abi.encodePacked(v.actionDigest(action, v.nonce())), v.PQ_CONTEXT());
        vm.prank(owner);
        return v.ownerAction(action, PQ_KEY, sig);
    }

    function _payA(uint256 dollars) internal returns (uint256) {
        vm.prank(agent);
        return vaultA.requestSharedPay(address(usdA), alice, dollars * 1e6);
    }

    function _payB(uint256 dollars) internal returns (uint256) {
        vm.prank(agent);
        return vaultB.requestSharedPay(address(usdB), alice, dollars * 1e18);
    }
}

contract SharedBudgetTest is SharedFixture {
    function test_setUpLinksBothVaults() public view {
        assertEq(ledger.groupCap(owner), SHARED_CAP, "group cap");
        assertEq(ledger.members(owner).length, 2, "two members");
        assertEq(vaultA.sharedGroup(), owner, "group is the owner wallet");
        assertEq(factoryA.VERSION(), 5, "factory version");
        assertEq(sys.subscriptions(), 8, "four topics on each hub");
    }

    /// The demo: a $500 shared budget, $300 asked for on each chain at once. One passes, one is
    /// refused, and the refused vault gets its own budget back.
    function test_twoRequestsAtOnce_onePassesOneRefused() public {
        _payA(300);
        _payB(300);
        // Both vaults hold the agent's budget while they wait.
        assertEq(vaultA.available(agent, address(usdA)), 300e6, "A held");
        assertEq(vaultB.available(agent, address(usdB)), 300e18, "B held");

        _relay();

        assertEq(usdA.balanceOf(alice), 300e6, "A paid");
        assertEq(usdB.balanceOf(alice), 0, "B refused");
        assertEq(vaultB.available(agent, address(usdB)), 600e18, "B budget back");
        assertEq(ledger.spentToday(owner), 300e18, "shared total");
        assertEq(uint256(vaultA.sharedSpend(1).kind), 0, "A answered");
        assertEq(uint256(vaultB.sharedSpend(1).kind), 0, "B answered");
    }

    function test_fitsUnderCapBothPass() public {
        _payA(200);
        _payB(300);
        _relay();
        assertEq(usdA.balanceOf(alice), 200e6, "A paid");
        assertEq(usdB.balanceOf(alice), 300e18, "B paid");
        assertEq(ledger.spentToday(owner), 500e18, "exactly the cap");
        _payA(1);
        _relay();
        assertEq(usdA.balanceOf(alice), 200e6, "over the cap refused");
    }

    function test_directSpendBlockedWhileLinked() public {
        vm.prank(agent);
        vm.expectRevert(SharedAgentBudgetVault.SharedBudgetOn.selector);
        vaultA.pay(address(usdA), alice, 1e6);
        vm.prank(agent);
        vm.expectRevert(SharedAgentBudgetVault.SharedBudgetOn.selector);
        vaultA.execute(address(usdA), 1e6, address(router), abi.encodeCall(MockRouter.bridge, (address(usdA), 1e6, alice)), 0);
    }

    function test_vaultOwnCapsStillApply() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(AgentBudgetVault.OverPaymentCap.selector, 401e6, 400e6));
        vaultA.requestSharedPay(address(usdA), alice, 401e6);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(AgentBudgetVault.RecipientNotAllowed.selector, address(0xBAD)));
        vaultA.requestSharedPay(address(usdA), address(0xBAD), 1e6);
    }

    function test_onlySharedTokens() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(SharedAgentBudgetVault.NotSharedToken.selector, address(other)));
        vaultA.requestSharedPay(address(other), alice, 1e6);
    }

    function test_executeSettlesWhatWasNotSpent() public {
        bytes memory data = abi.encodeCall(MockRouter.bridgeHalf, (address(usdA), 300e6, alice));
        vm.prank(agent);
        vaultA.requestSharedExecute(address(usdA), 300e6, address(router), data, bytes32("ref"));
        _relay();
        assertEq(usdA.balanceOf(alice), 150e6, "router pulled half");
        assertEq(ledger.spentToday(owner), 150e18, "ledger gave back the rest");
        assertEq(vaultA.available(agent, address(usdA)), 450e6, "vault gave back the rest");

        _payB(300); // 150 + 300 fits under 500
        _relay();
        assertEq(usdB.balanceOf(alice), 300e18, "B paid");
    }

    function test_failedCallIsReleased() public {
        bytes memory data = abi.encodeCall(MockRouter.fail, ());
        vm.prank(agent);
        vaultA.requestSharedExecute(address(usdA), 300e6, address(router), data, 0);
        _relay();
        assertEq(ledger.spentToday(owner), 0, "released");
        assertEq(vaultA.available(agent, address(usdA)), 600e6, "budget back");
    }

    function test_pausedBeforeTheAnswerReleases() public {
        _payA(300);
        vm.prank(owner);
        vaultA.pause();
        _relay();
        assertEq(usdA.balanceOf(alice), 0, "nothing paid while paused");
        assertEq(ledger.spentToday(owner), 0, "released");
    }

    function test_recipientRemovedBeforeTheAnswerReleases() public {
        _payA(300);
        _act(vaultA, abi.encodeCall(AgentBudgetVault.setRecipientAllowed, (alice, false)));
        _relay();
        assertEq(usdA.balanceOf(alice), 0, "not paid");
        assertEq(ledger.spentToday(owner), 0, "released");
    }

    function test_expireWhenNoAnswer() public {
        uint256 id = _payA(300);
        vm.expectRevert(abi.encodeWithSelector(SharedAgentBudgetVault.NotExpired.selector, START + 1 hours));
        vaultA.expireSharedSpend(id);

        vm.warp(START + 1 hours);
        vaultA.expireSharedSpend(id); // anyone can
        assertEq(vaultA.available(agent, address(usdA)), 600e6, "budget back");

        _relay(); // the ledger sees the request, approves, then sees the release
        assertEq(usdA.balanceOf(alice), 0, "late yes ignored");
        assertEq(ledger.spentToday(owner), 0, "nothing counted");
    }

    function test_givenUpBeforeTheLedgerSawIt() public {
        uint256 id = _payA(300);
        vm.warp(START + 1 hours);
        vaultA.expireSharedSpend(id);
        uint256 before = sys.callbackCount();
        _relay(true); // the release arrives before the request
        assertEq(sys.callbackCount(), before, "no answer sent");
        assertEq(ledger.spentToday(owner), 0, "nothing counted");
    }

    function test_duplicateLogCountedOnce() public {
        _payA(300);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 k; k < logs.length; ++k) {
            _feed(logs[k]);
            _feed(logs[k]);
        }
        assertEq(sys.callbackCount(), delivered + 1, "one answer");
        assertEq(ledger.spentToday(owner), 300e18, "counted once");
        _relay();
        assertEq(usdA.balanceOf(alice), 300e6, "paid once");
    }

    function test_lowestCapWins() public {
        bytes32 id = _act(vaultB, abi.encodeCall(SharedAgentBudgetVault.setSharedBudget, (200e18)));
        assertEq(uint256(id), 0, "lowering takes effect at once");
        _relay();
        assertEq(ledger.groupCap(owner), 200e18, "lowest cap");
        _payA(250);
        _relay();
        assertEq(usdA.balanceOf(alice), 0, "refused under the lower cap");
    }

    function test_raisingOrUnlinkingWaits() public {
        bytes32 raise = _act(vaultA, abi.encodeCall(SharedAgentBudgetVault.setSharedBudget, (800e18)));
        assertTrue(raise != bytes32(0), "raise queued");
        uint256 n = vaultA.nonce();
        bytes memory unlink = abi.encodeCall(SharedAgentBudgetVault.setSharedBudget, (0));
        assertTrue(_act(vaultA, unlink) != bytes32(0), "unlink queued");
        assertEq(vaultA.sharedCapUsd(), SHARED_CAP, "still linked");

        vm.warp(START + 48 hours);
        vaultA.executeQueued(n, unlink);
        _relay();
        assertEq(ledger.members(owner).length, 1, "A left the group");
        vm.prank(agent);
        vaultA.pay(address(usdA), alice, 300e6);
        assertEq(usdA.balanceOf(alice), 300e6, "A pays directly again");
    }

    function test_totalStartsAgainEachDay() public {
        _payA(400);
        _relay();
        _payB(200);
        _relay();
        assertEq(usdB.balanceOf(alice), 0, "over today's cap");
        vm.warp((START / 1 days + 1) * 1 days); // 00:00 UTC
        _payB(200);
        _relay();
        assertEq(usdB.balanceOf(alice), 200e18, "new day");
        assertEq(ledger.spentToday(owner), 200e18, "today's total");
    }

    function test_onlyTheHubCanAnswer() public {
        uint256 id = _payA(300);
        vm.expectRevert(SharedAgentBudgetVault.NotHub.selector);
        vaultA.sharedDecision(id, true);
    }

    function test_hubTakesAnswersOnlyFromProxyAndLedger() public {
        uint256 id = _payA(300);
        vm.expectRevert(abi.encodeWithSelector(ReactivePayer.NotServiceProvider.selector, address(this)));
        hubA.decide(address(ledger), address(vaultA), id, true);
        vm.prank(proxyA);
        vm.expectRevert(abi.encodeWithSelector(SharedBudgetHub.NotLedger.selector, address(0xBAD)));
        hubA.decide(address(0xBAD), address(vaultA), id, true);
        vm.prank(proxyB); // the other chain's proxy
        vm.expectRevert(abi.encodeWithSelector(ReactivePayer.NotServiceProvider.selector, proxyB));
        hubA.decide(address(ledger), address(vaultA), id, true);
    }

    function test_hubTakesReportsOnlyFromItsVaults() public {
        vm.expectRevert(abi.encodeWithSelector(SharedBudgetHub.NotAVault.selector, address(this)));
        hubA.request(owner, 1, 1e18, SHARED_CAP, 99);
        vm.prank(address(vaultB)); // a vault from the other chain's factory
        vm.expectRevert(abi.encodeWithSelector(SharedBudgetHub.NotAVault.selector, address(vaultB)));
        hubA.link(owner, 1e18, 99);
    }

    function test_ledgerTakesLogsOnlyFromSystemAndHubs() public {
        LogRecord memory r;
        vm.expectRevert(abi.encodeWithSelector(ReactivePayer.NotServiceProvider.selector, address(this)));
        ledger.react(r);

        // A log from some other contract with the same topic is ignored.
        r.chainId = CHAIN_A;
        r.contractAddress = address(0xBAD);
        r.topic0 = ledger.REQUESTED_TOPIC();
        r.topic1 = uint256(uint160(owner));
        r.topic2 = uint256(uint160(address(vaultA)));
        r.topic3 = 77;
        r.opCode = 4;
        r.data = abi.encode(uint256(1e18), SHARED_CAP, uint64(9));
        uint256 before = sys.callbackCount();
        vm.prank(SYS);
        ledger.react(r);
        assertEq(sys.callbackCount(), before, "ignored");
    }

    function test_ledgerReadsTheHubsEvents() public view {
        assertTrue(ledger.LINKED_TOPIC() == uint256(SharedBudgetHub.Linked.selector), "Linked");
        assertTrue(ledger.REQUESTED_TOPIC() == uint256(SharedBudgetHub.SpendRequested.selector), "SpendRequested");
        assertTrue(ledger.SETTLED_TOPIC() == uint256(SharedBudgetHub.SpendSettled.selector), "SpendSettled");
        assertTrue(ledger.RELEASED_TOPIC() == uint256(SharedBudgetHub.SpendReleased.selector), "SpendReleased");
    }

    function test_hubsLockedAfterSetUp() public {
        vm.expectRevert(SharedBudgetLedger.NotOwner.selector);
        ledger.addHub(1, address(0x1234));
    }

    function test_bindFactoryOnce() public {
        vm.expectRevert(SharedBudgetHub.AlreadyBound.selector);
        hubA.bindFactory(factoryA);
    }

    function test_contractSizes() public view {
        assertTrue(address(vaultA).code.length <= 24_576, "vault under 24 KB");
        assertTrue(address(factoryA).code.length <= 24_576, "factory under 24 KB");
        assertTrue(address(ledger).code.length <= 24_576, "ledger under 24 KB");
    }

    function test_predictVault() public {
        address someone = address(0x5EE);
        address predicted = factoryA.predictVault(someone, keccak256(PQ_KEY), someone, address(0));
        vm.prank(someone);
        address made = factoryA.createVault(keccak256(PQ_KEY), someone, address(0));
        assertEq(made, predicted, "predicted address");
    }

    /// Random requests on both chains, all in flight at once: what reaches alice in dollars never
    /// passes the shared cap, and always equals what the ledger counted.
    function test_fuzz_neverOverSharedCap(uint256 seed) public {
        for (uint256 i; i < 6; ++i) {
            uint256 dollars = bound(uint256(keccak256(abi.encode(seed, i))), 1, 300);
            if (uint256(keccak256(abi.encode(seed, i, "chain"))) % 2 == 0) {
                if (vaultA.available(agent, address(usdA)) >= dollars * 1e6) _payA(dollars);
            } else {
                if (vaultB.available(agent, address(usdB)) >= dollars * 1e18) _payB(dollars);
            }
        }
        _relay();
        uint256 paid = usdA.balanceOf(alice) * 1e12 + usdB.balanceOf(alice);
        assertTrue(paid <= SHARED_CAP, "within the shared cap");
        assertEq(paid, ledger.spentToday(owner), "ledger matches what was paid");
    }
}
