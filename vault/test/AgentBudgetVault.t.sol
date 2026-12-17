// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {AgentBudgetVault} from "../contracts/AgentBudgetVault.sol";
import {AgentBudgetVaultFactory} from "../contracts/AgentBudgetVaultFactory.sol";
import {IPqVerifier} from "../contracts/IPqVerifier.sol";
import {TestBase} from "./utils/TestBase.sol";
import {
    MockToken,
    MockRouter,
    MockPrivacyDeposit,
    GreedyRouter,
    ReentrantRouter,
    LazyRouter,
    RefundingRouter,
    MockPqVerifier
} from "./mocks/Mocks.sol";

/// Shared set-up: a vault with one agent, one token, one recipient and two approved
/// contracts, all added through the real owner flow (post-quantum signature, then the
/// 48-hour wait).
abstract contract VaultFixture is TestBase {
    uint128 constant PER_PAYMENT = 100e6;
    uint128 constant PER_DAY = 300e6;
    uint256 constant START = 1_800_000_000;

    address owner = address(0xA11CE);
    address withdrawTo = address(0xB0B);
    address guardian = address(0x6A4D);
    address agent = address(0xA6E47);
    address alice = address(0xA1);
    address mallory = address(0xBAD);

    bytes PQ_KEY = bytes("owner ML-DSA-44 public key (stand-in)");
    bytes OTHER_PQ_KEY = bytes("someone else's ML-DSA-44 key");

    MockPqVerifier pq;
    AgentBudgetVaultFactory factory;
    AgentBudgetVault vault;
    MockToken usdc;
    MockToken other;
    MockRouter router;
    MockPrivacyDeposit privacy;

    function setUp() public virtual {
        vm.warp(START - 3 days);
        pq = new MockPqVerifier();
        factory = new AgentBudgetVaultFactory(IPqVerifier(address(pq)), 0, new address[](0));
        usdc = new MockToken("USD Coin", "USDC");
        other = new MockToken("Other", "OTH");
        router = new MockRouter();
        privacy = new MockPrivacyDeposit();

        vm.prank(owner);
        vault = AgentBudgetVault(factory.createVault(keccak256(PQ_KEY), withdrawTo, guardian));

        usdc.mint(address(vault), 10_000e6);
        other.mint(address(vault), 10_000e6);

        bytes[] memory actions = new bytes[](7);
        actions[0] = abi.encodeCall(AgentBudgetVault.setAgent, (agent, uint64(START + 30 days)));
        actions[1] = abi.encodeCall(AgentBudgetVault.setTokenLimit, (agent, address(usdc), PER_PAYMENT, PER_DAY));
        actions[2] = abi.encodeCall(AgentBudgetVault.setRecipientAllowed, (alice, true));
        actions[3] = abi.encodeCall(AgentBudgetVault.setCallAllowed, (address(router), MockRouter.bridge.selector, true));
        actions[4] =
            abi.encodeCall(AgentBudgetVault.setCallAllowed, (address(router), MockRouter.bridgeHalf.selector, true));
        actions[5] = abi.encodeCall(AgentBudgetVault.setCallAllowed, (address(router), MockRouter.fail.selector, true));
        actions[6] = abi.encodeCall(
            AgentBudgetVault.setCallAllowed, (address(privacy), MockPrivacyDeposit.deposit.selector, true)
        );
        uint256 firstNonce = vault.nonce();
        for (uint256 i = 0; i < actions.length; i++) {
            _act(actions[i]);
        }
        vm.warp(START);
        for (uint256 i = 0; i < actions.length; i++) {
            vault.executeQueued(firstNonce + i, actions[i]);
        }
    }

    function _sign(bytes memory key, bytes32 digest) internal view returns (bytes memory) {
        return pq.sign(key, abi.encodePacked(digest), vault.PQ_CONTEXT());
    }

    /// Owner action with a valid post-quantum signature. Returns the queue id (zero if it ran at once).
    function _act(bytes memory action) internal returns (bytes32) {
        bytes memory sig = _sign(PQ_KEY, vault.actionDigest(action, vault.nonce()));
        vm.prank(owner);
        return vault.ownerAction(action, PQ_KEY, sig);
    }

    /// Owner action that loosens limits: queue it, wait 48 hours, run it.
    function _actAndWait(bytes memory action) internal {
        uint256 n = vault.nonce();
        bytes32 id = _act(action);
        require(id != bytes32(0), "expected the action to be queued");
        vm.warp(block.timestamp + 48 hours);
        vault.executeQueued(n, action);
    }
}

contract AgentSpendingTest is VaultFixture {
    // ---------------- direct payments ----------------

    function test_agentPaysApprovedWallet() public {
        vm.prank(agent);
        vault.pay(address(usdc), alice, 50e6);
        assertEq(usdc.balanceOf(alice), 50e6, "alice paid");
        assertEq(vault.available(agent, address(usdc)), PER_DAY - 50e6, "budget used");
    }

    function test_payOverPaymentCapReverts() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(AgentBudgetVault.OverPaymentCap.selector, 101e6, PER_PAYMENT));
        vault.pay(address(usdc), alice, 101e6);
    }

    function test_zeroAmountReverts() public {
        vm.prank(agent);
        vm.expectRevert(AgentBudgetVault.ZeroAmount.selector);
        vault.pay(address(usdc), alice, 0);
    }

    function test_dailyCapThenGradualRefill() public {
        vm.startPrank(agent);
        vault.pay(address(usdc), alice, 100e6);
        vault.pay(address(usdc), alice, 100e6);
        vault.pay(address(usdc), alice, 100e6);
        vm.expectRevert(abi.encodeWithSelector(AgentBudgetVault.OverDailyCap.selector, 1e6, 0));
        vault.pay(address(usdc), alice, 1e6);
        vm.stopPrank();

        // A third of the daily cap comes back after 8 hours.
        vm.warp(START + 8 hours);
        assertEq(vault.available(agent, address(usdc)), 100e6, "refilled a third");
        vm.startPrank(agent);
        vault.pay(address(usdc), alice, 100e6);
        vm.expectRevert();
        vault.pay(address(usdc), alice, 1e6);
        vm.stopPrank();

        vm.warp(START + 8 hours + 1 days);
        assertEq(vault.available(agent, address(usdc)), PER_DAY, "full after a day");
    }

    function test_unknownRecipientReverts() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(AgentBudgetVault.RecipientNotAllowed.selector, mallory));
        vault.pay(address(usdc), mallory, 1e6);
    }

    function test_removedRecipientRevertsAtOnce() public {
        _act(abi.encodeCall(AgentBudgetVault.setRecipientAllowed, (alice, false)));
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(AgentBudgetVault.RecipientNotAllowed.selector, alice));
        vault.pay(address(usdc), alice, 1e6);
    }

    function test_strangerCannotSpend() public {
        vm.prank(mallory);
        vm.expectRevert(abi.encodeWithSelector(AgentBudgetVault.NotAnAgent.selector, mallory));
        vault.pay(address(usdc), alice, 1e6);
    }

    function test_expiredAgentCannotSpend() public {
        vm.warp(START + 30 days);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(AgentBudgetVault.AgentExpired.selector, agent));
        vault.pay(address(usdc), alice, 1e6);
    }

    function test_walletAloneRevokesAgentAtOnce() public {
        vm.prank(owner);
        vault.revokeAgentNow(agent);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(AgentBudgetVault.NotAnAgent.selector, agent));
        vault.pay(address(usdc), alice, 1e6);
    }

    function test_tokenNotOnListReverts() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(AgentBudgetVault.TokenNotAllowed.selector, address(other)));
        vault.pay(address(other), alice, 1e6);
    }

    // ---------------- pause and guardian ----------------

    function test_guardianPausesAndOnlyOwnerResumes() public {
        vm.prank(guardian);
        vault.pause();

        vm.prank(agent);
        vm.expectRevert(AgentBudgetVault.VaultPaused.selector);
        vault.pay(address(usdc), alice, 1e6);

        vm.prank(guardian);
        vm.expectRevert(AgentBudgetVault.NotSelf.selector);
        vault.unpause();

        _act(abi.encodeCall(AgentBudgetVault.unpause, ()));
        vm.prank(agent);
        vault.pay(address(usdc), alice, 1e6);
    }

    function test_guardianCannotActAsOwner() public {
        bytes memory action = abi.encodeCall(AgentBudgetVault.withdraw, (address(usdc), 1e6));
        bytes memory sig = _sign(PQ_KEY, vault.actionDigest(action, vault.nonce()));
        vm.prank(guardian);
        vm.expectRevert(AgentBudgetVault.NotOwner.selector);
        vault.ownerAction(action, PQ_KEY, sig);
    }

    function test_strangerCannotPause() public {
        vm.prank(mallory);
        vm.expectRevert(AgentBudgetVault.NotOwnerOrGuardian.selector);
        vault.pause();
    }

    // ---------------- withdrawals ----------------

    function test_withdrawGoesOnlyToPresetWalletEvenWhilePaused() public {
        vm.prank(owner);
        vault.pause();
        bytes32 id = _act(abi.encodeCall(AgentBudgetVault.withdraw, (address(usdc), 1_000e6)));
        assertTrue(id == bytes32(0), "withdrawal runs at once");
        assertEq(usdc.balanceOf(withdrawTo), 1_000e6, "preset wallet paid");
        assertEq(usdc.balanceOf(owner), 0, "owner wallet untouched");
    }

    function test_nobodyCanCallSettingsDirectly() public {
        vm.prank(owner);
        vm.expectRevert(AgentBudgetVault.NotSelf.selector);
        vault.withdraw(address(usdc), 1e6);
        vm.prank(agent);
        vm.expectRevert(AgentBudgetVault.NotSelf.selector);
        vault.setTokenLimit(agent, address(usdc), 1_000e6, 1_000e6);
    }

    function test_vaultRejectsEther() public {
        (bool ok,) = address(vault).call{value: 0}("");
        assertTrue(!ok, "plain transfer rejected");
    }

    // ---------------- contract calls ----------------

    function test_executeUsesExactApprovalAndResetsIt() public {
        bytes memory data = abi.encodeCall(MockRouter.bridge, (address(usdc), 80e6, alice));
        vm.prank(agent);
        uint256 spent = vault.execute(address(usdc), 80e6, address(router), data, bytes32("order-1"));
        assertEq(spent, 80e6, "spent");
        assertEq(usdc.balanceOf(alice), 80e6, "bridged");
        assertEq(usdc.allowance(address(vault), address(router)), 0, "approval reset");
        assertEq(vault.available(agent, address(usdc)), PER_DAY - 80e6, "budget used");
    }

    function test_executeGivesBackWhatWasNotPulled() public {
        bytes memory data = abi.encodeCall(MockRouter.bridgeHalf, (address(usdc), 80e6, alice));
        vm.prank(agent);
        uint256 spent = vault.execute(address(usdc), 80e6, address(router), data, bytes32(0));
        assertEq(spent, 40e6, "half pulled");
        assertEq(vault.available(agent, address(usdc)), PER_DAY - 40e6, "unused part refunded");
        assertEq(usdc.allowance(address(vault), address(router)), 0, "approval reset");
    }

    function test_privatePayoutDeposit() public {
        bytes memory data = abi.encodeCall(MockPrivacyDeposit.deposit, (address(usdc), 60e6));
        bytes32 ref = keccak256(abi.encode(bytes32("order-7"), bytes32("recipients-root")));
        vm.prank(agent);
        vault.execute(address(usdc), 60e6, address(privacy), data, ref);
        assertEq(usdc.balanceOf(address(privacy)), 60e6, "deposited");
    }

    function test_executeUnapprovedFunctionReverts() public {
        bytes memory data = abi.encodeWithSignature("sweep(address)", address(usdc));
        vm.prank(agent);
        vm.expectRevert(
            abi.encodeWithSelector(
                AgentBudgetVault.CallNotAllowed.selector, address(router), bytes4(keccak256("sweep(address)"))
            )
        );
        vault.execute(address(usdc), 1e6, address(router), data, bytes32(0));
    }

    function test_executeUnapprovedContractReverts() public {
        GreedyRouter greedy = new GreedyRouter();
        bytes memory data = abi.encodeCall(GreedyRouter.bridge, (address(usdc), 1e6, alice));
        vm.prank(agent);
        vm.expectRevert(
            abi.encodeWithSelector(AgentBudgetVault.CallNotAllowed.selector, address(greedy), GreedyRouter.bridge.selector)
        );
        vault.execute(address(usdc), 1e6, address(greedy), data, bytes32(0));
    }

    function test_executeCannotTargetTheTokenEvenIfAllowed() public {
        _actAndWait(abi.encodeCall(AgentBudgetVault.setCallAllowed, (address(usdc), usdc.transfer.selector, true)));
        bytes memory data = abi.encodeCall(usdc.transfer, (mallory, 1e6));
        vm.prank(agent);
        vm.expectRevert(
            abi.encodeWithSelector(AgentBudgetVault.CallNotAllowed.selector, address(usdc), usdc.transfer.selector)
        );
        vault.execute(address(usdc), 1e6, address(usdc), data, bytes32(0));
    }

    function test_greedyRouterCannotPullMoreThanApproved() public {
        GreedyRouter greedy = new GreedyRouter();
        _actAndWait(abi.encodeCall(AgentBudgetVault.setCallAllowed, (address(greedy), GreedyRouter.bridge.selector, true)));
        bytes memory data = abi.encodeCall(GreedyRouter.bridge, (address(usdc), 10e6, mallory));
        vm.prank(agent);
        vm.expectRevert(
            abi.encodeWithSelector(IERC20Errors.ERC20InsufficientAllowance.selector, address(greedy), 10e6, 20e6)
        );
        vault.execute(address(usdc), 10e6, address(greedy), data, bytes32(0));
        assertEq(usdc.balanceOf(mallory), 0, "nothing stolen");
    }

    function test_reentryIsBlocked() public {
        ReentrantRouter evil = new ReentrantRouter();
        _actAndWait(abi.encodeCall(AgentBudgetVault.setCallAllowed, (address(evil), ReentrantRouter.bridge.selector, true)));
        bytes memory data = abi.encodeCall(ReentrantRouter.bridge, (address(usdc), 10e6, address(0)));
        vm.prank(agent);
        vm.expectRevert(ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        vault.execute(address(usdc), 10e6, address(evil), data, bytes32(0));
    }

    function test_unusedApprovalDoesNotSurvive() public {
        LazyRouter lazy = new LazyRouter();
        _actAndWait(abi.encodeCall(AgentBudgetVault.setCallAllowed, (address(lazy), LazyRouter.bridge.selector, true)));
        bytes memory data = abi.encodeCall(LazyRouter.bridge, (address(usdc), 10e6, alice));
        vm.prank(agent);
        uint256 spent = vault.execute(address(usdc), 10e6, address(lazy), data, bytes32(0));
        assertEq(spent, 0, "nothing pulled");
        assertEq(usdc.allowance(address(vault), address(lazy)), 0, "approval reset");
        assertEq(vault.available(agent, address(usdc)), PER_DAY, "budget fully refunded");
    }

    function test_tokensSentBackDoNotRefundTheBudget() public {
        RefundingRouter refunder = new RefundingRouter();
        _actAndWait(
            abi.encodeCall(AgentBudgetVault.setCallAllowed, (address(refunder), RefundingRouter.bridge.selector, true))
        );
        uint256 before = vault.available(agent, address(usdc));
        bytes memory data = abi.encodeCall(RefundingRouter.bridge, (address(usdc), 90e6, alice));
        vm.prank(agent);
        uint256 spent = vault.execute(address(usdc), 90e6, address(refunder), data, bytes32(0));
        assertEq(spent, 90e6, "counts what was pulled");
        assertEq(vault.available(agent, address(usdc)), before - 90e6, "budget used");
    }

    function test_failedCallRevertsEverything() public {
        bytes memory data = abi.encodeCall(MockRouter.fail, ());
        vm.prank(agent);
        vm.expectRevert(bytes("router failed"));
        vault.execute(address(usdc), 10e6, address(router), data, bytes32(0));
        assertEq(vault.available(agent, address(usdc)), PER_DAY, "budget untouched");
    }

    function test_executeOverDailyCapReverts() public {
        vm.startPrank(agent);
        vault.pay(address(usdc), alice, 100e6);
        vault.pay(address(usdc), alice, 100e6);
        bytes memory data = abi.encodeCall(MockRouter.bridge, (address(usdc), 100e6, alice));
        vault.execute(address(usdc), 100e6, address(router), data, bytes32(0));
        vm.expectRevert(abi.encodeWithSelector(AgentBudgetVault.OverDailyCap.selector, 1e6, 0));
        vault.execute(address(usdc), 1e6, address(router), data, bytes32(0));
        vm.stopPrank();
    }

    // ---------------- settings checks ----------------

    function test_cannotAllowCallsToAWallet() public {
        bytes memory action = abi.encodeCall(AgentBudgetVault.setCallAllowed, (mallory, bytes4(0x12345678), true));
        uint256 n = vault.nonce();
        _act(action);
        vm.warp(block.timestamp + 48 hours);
        vm.expectRevert(abi.encodeWithSelector(AgentBudgetVault.NotAContract.selector, mallory));
        vault.executeQueued(n, action);
    }

    function test_cannotAllowCallsToTheVault() public {
        bytes memory action =
            abi.encodeCall(AgentBudgetVault.setCallAllowed, (address(vault), AgentBudgetVault.withdraw.selector, true));
        uint256 n = vault.nonce();
        _act(action);
        vm.warp(block.timestamp + 48 hours);
        vm.expectRevert(AgentBudgetVault.BadAddress.selector);
        vault.executeQueued(n, action);
    }

    function test_paymentCapAboveDailyCapReverts() public {
        // Lowering the daily cap below the payment cap is tightening, so it runs at once and reverts.
        bytes memory action = abi.encodeCall(AgentBudgetVault.setTokenLimit, (agent, address(usdc), 100e6, 50e6));
        bytes memory sig = _sign(PQ_KEY, vault.actionDigest(action, vault.nonce()));
        vm.prank(owner);
        vm.expectRevert(AgentBudgetVault.BadLimits.selector);
        vault.ownerAction(action, PQ_KEY, sig);
    }

    function test_ownerCannotBeAnAgent() public {
        bytes memory action = abi.encodeCall(AgentBudgetVault.setAgent, (owner, uint64(START + 10 days)));
        uint256 n = vault.nonce();
        _act(action);
        vm.warp(block.timestamp + 48 hours);
        vm.expectRevert(AgentBudgetVault.BadAddress.selector);
        vault.executeQueued(n, action);
    }

    // ---------------- fuzz ----------------

    /// Any single payment succeeds exactly when it is between 1 and the payment cap.
    function testFuzz_paymentAmount(uint256 amount) public {
        amount = bound(amount, 0, 2 * uint256(PER_PAYMENT));
        vm.prank(agent);
        if (amount == 0 || amount > PER_PAYMENT) {
            vm.expectRevert();
            vault.pay(address(usdc), alice, amount);
        } else {
            vault.pay(address(usdc), alice, amount);
            assertEq(usdc.balanceOf(alice), amount, "paid exactly");
        }
    }

    /// Whatever an agent tries, over any stretch of time it never gets more than the
    /// daily cap plus what refilled during that stretch.
    function testFuzz_neverBeatsTheRefillingCap(uint256 seed) public {
        uint256 paid;
        uint256 elapsed;
        for (uint256 i = 0; i < 12; i++) {
            uint256 r = uint256(keccak256(abi.encode(seed, i)));
            uint256 amount = bound(r, 1, PER_PAYMENT);
            uint256 gap = bound(r >> 128, 0, 6 hours);
            elapsed += gap;
            vm.warp(START + elapsed);
            vm.prank(agent);
            try vault.pay(address(usdc), alice, amount) {
                paid += amount;
            } catch {}
        }
        uint256 allowed = PER_DAY + (elapsed * PER_DAY) / 1 days;
        assertTrue(paid <= allowed, "spent more than the cap allows");
        assertEq(usdc.balanceOf(alice), paid, "balances match");
    }

    /// A target can never take more than the amount the agent named.
    function testFuzz_executeNeverSpendsMoreThanNamed(uint256 amount) public {
        amount = bound(amount, 1, PER_PAYMENT);
        uint256 before = usdc.balanceOf(address(vault));
        bytes memory data = abi.encodeCall(MockRouter.bridge, (address(usdc), amount, alice));
        vm.prank(agent);
        uint256 spent = vault.execute(address(usdc), amount, address(router), data, bytes32(0));
        assertEq(spent, amount, "spent");
        assertEq(before - usdc.balanceOf(address(vault)), amount, "vault balance moved by amount");
        assertEq(usdc.allowance(address(vault), address(router)), 0, "approval reset");
    }
}

contract OwnerKeysTest is VaultFixture {
    // ---------------- post-quantum signature ----------------

    function test_withdrawNeedsThePostQuantumSignature() public {
        bytes memory action = abi.encodeCall(AgentBudgetVault.withdraw, (address(usdc), 1e6));
        vm.prank(owner);
        vm.expectRevert(AgentBudgetVault.BadPqSignature.selector);
        vault.ownerAction(action, PQ_KEY, hex"00");
    }

    function test_wrongPostQuantumKeyReverts() public {
        bytes memory action = abi.encodeCall(AgentBudgetVault.withdraw, (address(usdc), 1e6));
        bytes memory sig = _sign(OTHER_PQ_KEY, vault.actionDigest(action, vault.nonce()));
        vm.prank(owner);
        vm.expectRevert(AgentBudgetVault.WrongPqKey.selector);
        vault.ownerAction(action, OTHER_PQ_KEY, sig);
    }

    function test_signatureForOneActionCannotRunAnother() public {
        bytes memory signed = abi.encodeCall(AgentBudgetVault.withdraw, (address(usdc), 1e6));
        bytes memory sent = abi.encodeCall(AgentBudgetVault.withdraw, (address(usdc), 9_000e6));
        bytes memory sig = _sign(PQ_KEY, vault.actionDigest(signed, vault.nonce()));
        vm.prank(owner);
        vm.expectRevert(AgentBudgetVault.BadPqSignature.selector);
        vault.ownerAction(sent, PQ_KEY, sig);
    }

    function test_signatureCannotBeReplayed() public {
        bytes memory action = abi.encodeCall(AgentBudgetVault.withdraw, (address(usdc), 1e6));
        bytes memory sig = _sign(PQ_KEY, vault.actionDigest(action, vault.nonce()));
        vm.startPrank(owner);
        vault.ownerAction(action, PQ_KEY, sig);
        vm.expectRevert(AgentBudgetVault.BadPqSignature.selector);
        vault.ownerAction(action, PQ_KEY, sig);
        vm.stopPrank();
        assertEq(usdc.balanceOf(withdrawTo), 1e6, "paid once");
    }

    function test_signatureForAnotherVaultFails() public {
        address owner2 = address(0x2222);
        vm.prank(owner2);
        AgentBudgetVault vault2 = AgentBudgetVault(factory.createVault(keccak256(PQ_KEY), withdrawTo, address(0)));
        usdc.mint(address(vault2), 100e6);
        bytes memory action = abi.encodeCall(AgentBudgetVault.withdraw, (address(usdc), 1e6));
        // Signed for vault 1, sent to vault 2 (same key, same nonce).
        bytes memory sig = _sign(PQ_KEY, vault.actionDigest(action, vault2.nonce()));
        vm.prank(owner2);
        vm.expectRevert(AgentBudgetVault.BadPqSignature.selector);
        vault2.ownerAction(action, PQ_KEY, sig);
    }

    function test_signatureForAnotherChainFails() public {
        bytes memory action = abi.encodeCall(AgentBudgetVault.withdraw, (address(usdc), 1e6));
        bytes memory sig = _sign(PQ_KEY, vault.actionDigest(action, vault.nonce()));
        vm.chainId(block.chainid + 1);
        vm.prank(owner);
        vm.expectRevert(AgentBudgetVault.BadPqSignature.selector);
        vault.ownerAction(action, PQ_KEY, sig);
    }

    function test_postQuantumKeyAloneCannotAct() public {
        // Anyone holding only the post-quantum key still needs the owner's wallet.
        bytes memory action = abi.encodeCall(AgentBudgetVault.withdraw, (address(usdc), 1e6));
        bytes memory sig = _sign(PQ_KEY, vault.actionDigest(action, vault.nonce()));
        vm.prank(mallory);
        vm.expectRevert(AgentBudgetVault.NotOwner.selector);
        vault.ownerAction(action, PQ_KEY, sig);
    }

    function test_unknownActionReverts() public {
        bytes memory action = abi.encodeCall(AgentBudgetVault.pay, (address(usdc), mallory, 1e6));
        bytes memory sig = _sign(PQ_KEY, vault.actionDigest(action, vault.nonce()));
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(AgentBudgetVault.UnknownAction.selector, AgentBudgetVault.pay.selector));
        vault.ownerAction(action, PQ_KEY, sig);
    }

    // ---------------- 48-hour wait ----------------

    function test_raisingACapWaits48Hours() public {
        bytes memory action = abi.encodeCall(AgentBudgetVault.setTokenLimit, (agent, address(usdc), 500e6, 1_000e6));
        uint256 n = vault.nonce();
        bytes32 id = _act(action);
        assertTrue(id != bytes32(0), "queued");
        (uint128 perPayment,) = vault.limits(agent, address(usdc));
        assertEq(perPayment, PER_PAYMENT, "unchanged for now");

        vm.warp(block.timestamp + 48 hours - 1);
        vm.expectRevert();
        vault.executeQueued(n, action);

        vm.warp(block.timestamp + 1);
        vault.executeQueued(n, action);
        (perPayment,) = vault.limits(agent, address(usdc));
        assertEq(perPayment, 500e6, "raised after 48 hours");
    }

    function test_loweringACapIsImmediate() public {
        bytes32 id = _act(abi.encodeCall(AgentBudgetVault.setTokenLimit, (agent, address(usdc), 10e6, 20e6)));
        assertTrue(id == bytes32(0), "ran at once");
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(AgentBudgetVault.OverPaymentCap.selector, 11e6, 10e6));
        vault.pay(address(usdc), alice, 11e6);
    }

    function test_newRecipientWaits48Hours() public {
        bytes memory action = abi.encodeCall(AgentBudgetVault.setRecipientAllowed, (mallory, true));
        uint256 n = vault.nonce();
        _act(action);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(AgentBudgetVault.RecipientNotAllowed.selector, mallory));
        vault.pay(address(usdc), mallory, 1e6);

        vm.warp(block.timestamp + 48 hours);
        vault.executeQueued(n, action);
        vm.prank(agent);
        vault.pay(address(usdc), mallory, 1e6);
        assertEq(usdc.balanceOf(mallory), 1e6, "paid after the wait");
    }

    function test_shorteningExpiryIsImmediateExtendingWaits() public {
        bytes32 id = _act(abi.encodeCall(AgentBudgetVault.setAgent, (agent, uint64(START + 1 days))));
        assertTrue(id == bytes32(0), "shortening ran at once");
        id = _act(abi.encodeCall(AgentBudgetVault.setAgent, (agent, uint64(START + 60 days))));
        assertTrue(id != bytes32(0), "extending queued");
        (, uint64 expiry) = vault.agents(agent);
        assertEq(expiry, START + 1 days, "still the short expiry");
    }

    function test_changingWithdrawWalletWaits48Hours() public {
        bytes memory action = abi.encodeCall(AgentBudgetVault.setWithdrawTo, (mallory));
        uint256 n = vault.nonce();
        _act(action);
        assertEq(vault.withdrawTo(), withdrawTo, "unchanged for now");
        vm.warp(block.timestamp + 48 hours);
        vault.executeQueued(n, action);
        assertEq(vault.withdrawTo(), mallory, "changed after 48 hours");
    }

    function test_guardianCancelsAQueuedChange() public {
        bytes memory action = abi.encodeCall(AgentBudgetVault.setWithdrawTo, (mallory));
        uint256 n = vault.nonce();
        bytes32 id = _act(action);
        vm.prank(guardian);
        vault.cancelQueued(id);
        vm.warp(block.timestamp + 48 hours);
        vm.expectRevert(abi.encodeWithSelector(AgentBudgetVault.NotQueued.selector, id));
        vault.executeQueued(n, action);
    }

    function test_guardianCannotBlockItsOwnReplacement() public {
        bytes memory action = abi.encodeCall(AgentBudgetVault.setGuardian, (address(0x7777)));
        uint256 n = vault.nonce();
        bytes32 id = _act(action);
        vm.prank(guardian);
        vm.expectRevert(AgentBudgetVault.GuardianCannotCancel.selector);
        vault.cancelQueued(id);
        vm.warp(block.timestamp + 48 hours);
        vault.executeQueued(n, action);
        assertEq(vault.guardian(), address(0x7777), "guardian replaced");
    }

    function test_strangerCannotCancel() public {
        bytes32 id = _act(abi.encodeCall(AgentBudgetVault.setWithdrawTo, (mallory)));
        vm.prank(mallory);
        vm.expectRevert(AgentBudgetVault.NotOwnerOrGuardian.selector);
        vault.cancelQueued(id);
    }

    function test_queuedChangeGoesStale() public {
        bytes memory action = abi.encodeCall(AgentBudgetVault.setWithdrawTo, (mallory));
        uint256 n = vault.nonce();
        _act(action);
        vm.warp(block.timestamp + 48 hours + 14 days + 1);
        vm.expectRevert();
        vault.executeQueued(n, action);
    }

    function test_changingTheQueuedActionDoesNotRunIt() public {
        bytes memory action = abi.encodeCall(AgentBudgetVault.setWithdrawTo, (alice));
        bytes memory swapped = abi.encodeCall(AgentBudgetVault.setWithdrawTo, (mallory));
        uint256 n = vault.nonce();
        _act(action);
        vm.warp(block.timestamp + 48 hours);
        vm.expectRevert();
        vault.executeQueued(n, swapped);
    }

    // ---------------- key recovery ----------------

    function test_walletReplacesLostPostQuantumKeyAfter14Days() public {
        bytes memory newKey = bytes("new ML-DSA-44 key");
        vm.prank(owner);
        vault.startPqKeyRecovery(keccak256(newKey));
        vm.warp(block.timestamp + 14 days - 1);
        vm.expectRevert();
        vault.finishRecovery();
        vm.warp(block.timestamp + 1);
        vault.finishRecovery();
        assertTrue(vault.pqKeyHash() == keccak256(newKey), "new key set");

        // The old key no longer works; the new one does.
        bytes memory action = abi.encodeCall(AgentBudgetVault.withdraw, (address(usdc), 1e6));
        bytes memory oldSig = _sign(PQ_KEY, vault.actionDigest(action, vault.nonce()));
        vm.prank(owner);
        vm.expectRevert(AgentBudgetVault.WrongPqKey.selector);
        vault.ownerAction(action, PQ_KEY, oldSig);
        bytes memory newSig = _sign(newKey, vault.actionDigest(action, vault.nonce()));
        vm.prank(owner);
        vault.ownerAction(action, newKey, newSig);
        assertEq(usdc.balanceOf(withdrawTo), 1e6, "withdrew with the new key");
    }

    function test_postQuantumKeyCancelsAStolenWalletsRecovery() public {
        // Someone with the owner's wallet tries to swap in their own post-quantum key.
        vm.prank(owner);
        vault.startPqKeyRecovery(keccak256(OTHER_PQ_KEY));
        bytes memory sig = _sign(PQ_KEY, vault.cancelRecoveryDigest(vault.nonce()));
        vm.prank(mallory); // anyone can send it
        vault.cancelRecoveryWithPq(PQ_KEY, sig);
        vm.warp(block.timestamp + 14 days);
        vm.expectRevert(AgentBudgetVault.NoRecovery.selector);
        vault.finishRecovery();
        assertTrue(vault.pqKeyHash() == keccak256(PQ_KEY), "key unchanged");
    }

    function test_postQuantumKeyReplacesLostWallet() public {
        address newOwner = address(0x0E3);
        bytes memory sig = _sign(PQ_KEY, vault.walletRecoveryDigest(newOwner, vault.nonce()));
        vm.prank(mallory); // anyone can send it
        vault.startWalletRecovery(newOwner, PQ_KEY, sig);
        vm.warp(block.timestamp + 14 days);
        vault.finishRecovery();
        assertEq(vault.owner(), newOwner, "new wallet is owner");
    }

    function test_walletCancelsAStolenPostQuantumKeysRecovery() public {
        bytes memory sig = _sign(PQ_KEY, vault.walletRecoveryDigest(mallory, vault.nonce()));
        vault.startWalletRecovery(mallory, PQ_KEY, sig);
        vm.prank(owner);
        vault.cancelRecovery();
        vm.warp(block.timestamp + 14 days);
        vm.expectRevert(AgentBudgetVault.NoRecovery.selector);
        vault.finishRecovery();
        assertEq(vault.owner(), owner, "owner unchanged");
    }

    function test_guardianCancelsRecovery() public {
        vm.prank(owner);
        vault.startPqKeyRecovery(keccak256(OTHER_PQ_KEY));
        vm.prank(guardian);
        vault.cancelRecovery();
        vm.warp(block.timestamp + 14 days);
        vm.expectRevert(AgentBudgetVault.NoRecovery.selector);
        vault.finishRecovery();
    }

    function test_strangerCannotStartOrCancelRecovery() public {
        vm.prank(mallory);
        vm.expectRevert(AgentBudgetVault.NotOwner.selector);
        vault.startPqKeyRecovery(keccak256(OTHER_PQ_KEY));

        bytes memory badSig = _sign(OTHER_PQ_KEY, vault.walletRecoveryDigest(mallory, vault.nonce()));
        vm.prank(mallory);
        vm.expectRevert(AgentBudgetVault.WrongPqKey.selector);
        vault.startWalletRecovery(mallory, OTHER_PQ_KEY, badSig);

        vm.prank(owner);
        vault.startPqKeyRecovery(keccak256(bytes("k")));
        vm.prank(mallory);
        vm.expectRevert(AgentBudgetVault.NotOwnerOrGuardian.selector);
        vault.cancelRecovery();
    }

    function test_onlyOneRecoveryAtATime() public {
        vm.prank(owner);
        vault.startPqKeyRecovery(keccak256(bytes("k")));
        bytes memory sig = _sign(PQ_KEY, vault.walletRecoveryDigest(mallory, vault.nonce()));
        vm.expectRevert(AgentBudgetVault.RecoveryPending.selector);
        vault.startWalletRecovery(mallory, PQ_KEY, sig);
    }

    // ---------------- fuzz ----------------

    /// No signature other than the right one ever authorises an owner action.
    function testFuzz_randomSignaturesNeverWork(bytes calldata sig) public {
        bytes memory action = abi.encodeCall(AgentBudgetVault.withdraw, (address(usdc), 1e6));
        vm.assume(keccak256(sig) != keccak256(_sign(PQ_KEY, vault.actionDigest(action, vault.nonce()))));
        vm.prank(owner);
        vm.expectRevert(AgentBudgetVault.BadPqSignature.selector);
        vault.ownerAction(action, PQ_KEY, sig);
    }
}

contract AgentBudgetVaultFactoryTest is TestBase {
    AgentBudgetVaultFactory factory;
    address owner = address(0xA11CE);
    address withdrawTo = address(0xB0B);
    bytes32 keyHash = keccak256("owner key");

    function setUp() public {
        factory = new AgentBudgetVaultFactory(IPqVerifier(address(new MockPqVerifier())), 0, new address[](0));
    }

    function test_createsVaultAtPredictedAddress() public {
        address predicted = factory.predictVault(owner, keyHash, withdrawTo, address(0));
        vm.prank(owner);
        address vault = factory.createVault(keyHash, withdrawTo, address(0));
        assertEq(vault, predicted, "predicted address");
        assertEq(factory.vaultOf(owner), vault, "registered");
        assertEq(AgentBudgetVault(vault).owner(), owner, "owner");
        assertEq(AgentBudgetVault(vault).withdrawTo(), withdrawTo, "withdraw wallet");
        assertTrue(AgentBudgetVault(vault).pqKeyHash() == keyHash, "post-quantum key");
        assertEq(address(AgentBudgetVault(vault).verifier()), address(factory.verifier()), "verifier");
    }

    function test_oneVaultPerOwner() public {
        vm.startPrank(owner);
        address vault = factory.createVault(keyHash, withdrawTo, address(0));
        vm.expectRevert(abi.encodeWithSelector(AgentBudgetVaultFactory.VaultExists.selector, vault));
        factory.createVault(keyHash, withdrawTo, address(0));
        vm.stopPrank();
    }

    function test_zeroWithdrawWalletReverts() public {
        vm.prank(owner);
        vm.expectRevert(AgentBudgetVault.ZeroAddress.selector);
        factory.createVault(keyHash, address(0), address(0));
    }

    function test_missingPostQuantumKeyReverts() public {
        vm.prank(owner);
        vm.expectRevert(AgentBudgetVault.WrongPqKey.selector);
        factory.createVault(bytes32(0), withdrawTo, address(0));
    }

    // ---------------- first budget, applied at creation ----------------

    function _firstBudget(address agent_, address token, address payee) internal view returns (bytes[] memory a) {
        a = new bytes[](3);
        a[0] = abi.encodeCall(AgentBudgetVault.setAgent, (agent_, uint64(block.timestamp + 30 days)));
        a[1] = abi.encodeCall(AgentBudgetVault.setTokenLimit, (agent_, token, 50e6, 100e6));
        a[2] = abi.encodeCall(AgentBudgetVault.setRecipientAllowed, (payee, true));
    }

    function test_firstBudgetStartsAtOnce() public {
        MockToken usd = new MockToken("USD", "USD");
        address agent = address(0xA6E47);
        address payee = address(0xA1);
        address predicted = factory.predictVault(owner, keyHash, withdrawTo, address(0));
        vm.prank(owner);
        AgentBudgetVault vault = AgentBudgetVault(
            factory.createVaultWithSetup(keyHash, withdrawTo, address(0), _firstBudget(agent, address(usd), payee))
        );
        assertEq(address(vault), predicted, "predicted address");
        assertTrue(vault.initialSetupDone(), "setup closed");
        assertEq(vault.nonce(), 0, "no signature used");
        usd.mint(address(vault), 1_000e6);
        vm.prank(agent);
        vault.pay(address(usd), payee, 50e6);
        assertEq(usd.balanceOf(payee), 50e6, "paid in the same block as creation");
        assertEq(vault.available(agent, address(usd)), 50e6, "daily cap applies");
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(AgentBudgetVault.OverPaymentCap.selector, 51e6, 50e6));
        vault.pay(address(usd), payee, 51e6);
    }

    function test_setupCannotTouchOwnerKeysGuardianOrMoney() public {
        bytes[5] memory banned = [
            abi.encodeCall(AgentBudgetVault.setOwner, (address(0xBAD))),
            abi.encodeCall(AgentBudgetVault.setPqKey, (keccak256("other key"))),
            abi.encodeCall(AgentBudgetVault.setGuardian, (address(0xBAD))),
            abi.encodeCall(AgentBudgetVault.setWithdrawTo, (address(0xBAD))),
            abi.encodeCall(AgentBudgetVault.unpause, ())
        ];
        for (uint256 i; i < banned.length; i++) {
            bytes[] memory a = new bytes[](1);
            a[0] = banned[i];
            vm.prank(owner);
            vm.expectRevert(abi.encodeWithSelector(AgentBudgetVault.NotASetupAction.selector, bytes4(banned[i])));
            factory.createVaultWithSetup(keyHash, withdrawTo, address(0), a);
        }
        bytes[] memory w = new bytes[](1);
        w[0] = abi.encodeCall(AgentBudgetVault.withdraw, (address(1), 1));
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(AgentBudgetVault.NotASetupAction.selector, AgentBudgetVault.withdraw.selector));
        factory.createVaultWithSetup(keyHash, withdrawTo, address(0), w);
        assertEq(factory.vaultOf(owner), address(0), "nothing was created");
    }

    function test_badSetupCreatesNothing() public {
        bytes[] memory a = new bytes[](1);
        a[0] = abi.encodeCall(AgentBudgetVault.setTokenLimit, (address(0xA6E47), address(1), 200e6, 100e6));
        vm.prank(owner);
        vm.expectRevert(AgentBudgetVault.BadLimits.selector);
        factory.createVaultWithSetup(keyHash, withdrawTo, address(0), a);
        assertEq(factory.vaultOf(owner), address(0), "nothing was created");
    }

    function test_setupRunsOnceAndOnlyFromTheFactory() public {
        vm.prank(owner);
        AgentBudgetVault vault = AgentBudgetVault(factory.createVault(keyHash, withdrawTo, address(0)));
        assertTrue(vault.initialSetupDone(), "plain createVault closes the setup too");
        bytes[] memory a = _firstBudget(address(0xA6E47), address(1), address(0xA1));
        vm.prank(owner);
        vm.expectRevert(AgentBudgetVault.NotFactory.selector);
        vault.initialSetup(a);

        // A vault this test deploys itself has this test as its factory: a second call is refused.
        AgentBudgetVault direct = new AgentBudgetVault(owner, keyHash, factory.verifier(), withdrawTo, address(0), 0, new address[](0));
        direct.initialSetup(new bytes[](0));
        vm.expectRevert(AgentBudgetVault.SetupClosed.selector);
        direct.initialSetup(a);
    }

    function test_changesAfterSetupStillWait48Hours() public {
        MockPqVerifier pq = MockPqVerifier(address(factory.verifier()));
        bytes memory key = bytes("owner key");
        address agent = address(0xA6E47);
        vm.prank(owner);
        AgentBudgetVault vault = AgentBudgetVault(
            factory.createVaultWithSetup(keccak256(key), withdrawTo, address(0), _firstBudget(agent, address(1), address(0xA1)))
        );
        bytes memory raise = abi.encodeCall(AgentBudgetVault.setTokenLimit, (agent, address(1), 60e6, 200e6));
        bytes memory sig = pq.sign(key, abi.encodePacked(vault.actionDigest(raise, 0)), vault.PQ_CONTEXT());
        vm.prank(owner);
        bytes32 id = vault.ownerAction(raise, key, sig);
        assertTrue(id != bytes32(0), "raising the cap after creation is queued");
        (, uint128 perDay) = vault.limits(agent, address(1));
        assertEq(perDay, 100e6, "the old cap still holds");
    }
}
