// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {AgentBudgetVault} from "../contracts/AgentBudgetVault.sol";
import {AgentBudgetVaultFactory} from "../contracts/AgentBudgetVaultFactory.sol";
import {TestBase} from "./utils/TestBase.sol";
import {
    MockToken, MockRouter, MockPrivacyDeposit, GreedyRouter, ReentrantRouter, LazyRouter
} from "./mocks/Mocks.sol";

contract AgentBudgetVaultTest is TestBase {
    uint128 constant PER_PAYMENT = 100e6;
    uint128 constant PER_DAY = 300e6;
    uint256 constant START = 1_800_000_000;

    address owner = address(0xA11CE);
    address withdrawTo = address(0xB0B);
    address guardian = address(0x6A4D);
    address agent = address(0xA6E47);
    address alice = address(0xA1);
    address mallory = address(0xBAD);

    AgentBudgetVaultFactory factory;
    AgentBudgetVault vault;
    MockToken usdc;
    MockToken other;
    MockRouter router;
    MockPrivacyDeposit privacy;

    function setUp() public {
        vm.warp(START);
        factory = new AgentBudgetVaultFactory();
        usdc = new MockToken("USD Coin", "USDC");
        other = new MockToken("Other", "OTH");
        router = new MockRouter();
        privacy = new MockPrivacyDeposit();

        vm.prank(owner);
        vault = AgentBudgetVault(factory.createVault(withdrawTo, guardian));

        usdc.mint(address(vault), 10_000e6);
        other.mint(address(vault), 10_000e6);

        vm.startPrank(owner);
        vault.setAgent(agent, uint64(START + 30 days));
        vault.setTokenLimit(agent, address(usdc), PER_PAYMENT, PER_DAY);
        vault.setRecipientAllowed(alice, true);
        vault.setCallAllowed(address(router), MockRouter.bridge.selector, true);
        vault.setCallAllowed(address(router), MockRouter.bridgeHalf.selector, true);
        vault.setCallAllowed(address(router), MockRouter.fail.selector, true);
        vault.setCallAllowed(address(privacy), MockPrivacyDeposit.deposit.selector, true);
        vm.stopPrank();
    }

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

    function test_removedRecipientReverts() public {
        vm.prank(owner);
        vault.setRecipientAllowed(alice, false);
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

    function test_revokedAgentCannotSpend() public {
        vm.prank(owner);
        vault.revokeAgent(agent);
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
        vm.expectRevert(AgentBudgetVault.NotOwner.selector);
        vault.unpause();

        vm.prank(owner);
        vault.unpause();
        vm.prank(agent);
        vault.pay(address(usdc), alice, 1e6);
    }

    function test_guardianCanOnlyPause() public {
        vm.startPrank(guardian);
        vm.expectRevert(AgentBudgetVault.NotOwner.selector);
        vault.withdraw(address(usdc), 1e6);
        vm.expectRevert(AgentBudgetVault.NotOwner.selector);
        vault.setAgent(guardian, uint64(START + 1 days));
        vm.expectRevert(AgentBudgetVault.NotOwner.selector);
        vault.setRecipientAllowed(guardian, true);
        vm.stopPrank();
    }

    function test_strangerCannotPause() public {
        vm.prank(mallory);
        vm.expectRevert(AgentBudgetVault.NotOwnerOrGuardian.selector);
        vault.pause();
    }

    // ---------------- withdrawals ----------------

    function test_withdrawGoesOnlyToPresetWalletEvenWhilePaused() public {
        vm.startPrank(owner);
        vault.pause();
        vault.withdraw(address(usdc), 1_000e6);
        vm.stopPrank();
        assertEq(usdc.balanceOf(withdrawTo), 1_000e6, "preset wallet paid");
        assertEq(usdc.balanceOf(owner), 0, "owner wallet untouched");
    }

    function test_agentCannotWithdraw() public {
        vm.prank(agent);
        vm.expectRevert(AgentBudgetVault.NotOwner.selector);
        vault.withdraw(address(usdc), 1e6);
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
            abi.encodeWithSelector(AgentBudgetVault.CallNotAllowed.selector, address(router), bytes4(keccak256("sweep(address)")))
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
        vm.prank(owner);
        vault.setCallAllowed(address(usdc), usdc.transfer.selector, true);
        bytes memory data = abi.encodeCall(usdc.transfer, (mallory, 1e6));
        vm.prank(agent);
        vm.expectRevert(
            abi.encodeWithSelector(AgentBudgetVault.CallNotAllowed.selector, address(usdc), usdc.transfer.selector)
        );
        vault.execute(address(usdc), 1e6, address(usdc), data, bytes32(0));
    }

    function test_greedyRouterCannotPullMoreThanApproved() public {
        GreedyRouter greedy = new GreedyRouter();
        vm.prank(owner);
        vault.setCallAllowed(address(greedy), GreedyRouter.bridge.selector, true);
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
        vm.prank(owner);
        vault.setCallAllowed(address(evil), ReentrantRouter.bridge.selector, true);
        bytes memory data = abi.encodeCall(ReentrantRouter.bridge, (address(usdc), 10e6, address(0)));
        vm.prank(agent);
        vm.expectRevert(ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        vault.execute(address(usdc), 10e6, address(evil), data, bytes32(0));
    }

    function test_unusedApprovalDoesNotSurvive() public {
        LazyRouter lazy = new LazyRouter();
        vm.prank(owner);
        vault.setCallAllowed(address(lazy), LazyRouter.bridge.selector, true);
        bytes memory data = abi.encodeCall(LazyRouter.bridge, (address(usdc), 10e6, alice));
        vm.prank(agent);
        uint256 spent = vault.execute(address(usdc), 10e6, address(lazy), data, bytes32(0));
        assertEq(spent, 0, "nothing pulled");
        assertEq(usdc.allowance(address(vault), address(lazy)), 0, "approval reset");
        assertEq(vault.available(agent, address(usdc)), PER_DAY, "budget fully refunded");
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

    // ---------------- owner settings ----------------

    function test_cannotAllowCallsToAWallet() public {
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(AgentBudgetVault.NotAContract.selector, mallory));
        vault.setCallAllowed(mallory, bytes4(0x12345678), true);
    }

    function test_cannotAllowCallsToTheVault() public {
        vm.prank(owner);
        vm.expectRevert(AgentBudgetVault.BadAddress.selector);
        vault.setCallAllowed(address(vault), AgentBudgetVault.withdraw.selector, true);
    }

    function test_paymentCapAboveDailyCapReverts() public {
        vm.prank(owner);
        vm.expectRevert(AgentBudgetVault.BadLimits.selector);
        vault.setTokenLimit(agent, address(usdc), 301e6, 300e6);
    }

    function test_ownerCannotBeAnAgent() public {
        vm.prank(owner);
        vm.expectRevert(AgentBudgetVault.BadAddress.selector);
        vault.setAgent(owner, uint64(START + 1 days));
    }

    function test_pastExpiryReverts() public {
        vm.prank(owner);
        vm.expectRevert(AgentBudgetVault.BadExpiry.selector);
        vault.setAgent(address(0xC0FFEE), uint64(START));
    }

    function test_onlyOwnerChangesSettings() public {
        vm.startPrank(agent);
        vm.expectRevert(AgentBudgetVault.NotOwner.selector);
        vault.setTokenLimit(agent, address(usdc), 1_000e6, 1_000e6);
        vm.expectRevert(AgentBudgetVault.NotOwner.selector);
        vault.setRecipientAllowed(mallory, true);
        vm.expectRevert(AgentBudgetVault.NotOwner.selector);
        vault.setCallAllowed(address(router), bytes4(0xdeadbeef), true);
        vm.expectRevert(AgentBudgetVault.NotOwner.selector);
        vault.setGuardian(agent);
        vm.expectRevert(AgentBudgetVault.NotOwner.selector);
        vault.setPrivateRecipientsRoot(bytes32(uint256(1)));
        vm.stopPrank();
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

contract AgentBudgetVaultFactoryTest is TestBase {
    AgentBudgetVaultFactory factory;
    address owner = address(0xA11CE);
    address withdrawTo = address(0xB0B);

    function setUp() public {
        factory = new AgentBudgetVaultFactory();
    }

    function test_createsVaultAtPredictedAddress() public {
        address predicted = factory.predictVault(owner, withdrawTo, address(0));
        vm.prank(owner);
        address vault = factory.createVault(withdrawTo, address(0));
        assertEq(vault, predicted, "predicted address");
        assertEq(factory.vaultOf(owner), vault, "registered");
        assertEq(AgentBudgetVault(vault).owner(), owner, "owner");
        assertEq(AgentBudgetVault(vault).withdrawTo(), withdrawTo, "withdraw wallet");
    }

    function test_oneVaultPerOwner() public {
        vm.startPrank(owner);
        address vault = factory.createVault(withdrawTo, address(0));
        vm.expectRevert(abi.encodeWithSelector(AgentBudgetVaultFactory.VaultExists.selector, vault));
        factory.createVault(withdrawTo, address(0));
        vm.stopPrank();
    }

    function test_zeroWithdrawWalletReverts() public {
        vm.prank(owner);
        vm.expectRevert(AgentBudgetVault.ZeroAddress.selector);
        factory.createVault(address(0), address(0));
    }
}
