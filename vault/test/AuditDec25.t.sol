// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AgentBudgetVault} from "../contracts/AgentBudgetVault.sol";
import {AgentBudgetVaultFactory} from "../contracts/AgentBudgetVaultFactory.sol";
import {SharedAgentBudgetVault} from "../contracts/shared/SharedAgentBudgetVault.sol";
import {VaultFixture} from "./AgentBudgetVault.t.sol";
import {SharedFixture} from "./SharedBudget.t.sol";
import {Vm} from "./utils/TestBase.sol";

/// Proof tests for the Dec 25 audit.

/// A revoked agent must not come back through a change that was already waiting when it was revoked.
contract RevokedAgentStaysRevokedTest is VaultFixture {
    function _queueExtension() internal returns (uint256 n, bytes memory extend) {
        extend = abi.encodeCall(AgentBudgetVault.setAgent, (agent, uint64(START + 90 days)));
        n = vault.nonce();
        assertTrue(_act(extend) != bytes32(0), "extension queued");
    }

    function test_revokeNowCancelsAWaitingExtension() public {
        (uint256 n, bytes memory extend) = _queueExtension();
        vm.prank(owner);
        vault.revokeAgentNow(agent);

        vm.warp(block.timestamp + 48 hours);
        vm.expectRevert(abi.encodeWithSelector(AgentBudgetVault.AgentRevokedSinceQueued.selector, agent));
        vault.executeQueued(n, extend);

        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(AgentBudgetVault.NotAnAgent.selector, agent));
        vault.pay(address(usdc), alice, 50e6);
    }

    function test_signedRevokeAlsoCancelsAWaitingExtension() public {
        (uint256 n, bytes memory extend) = _queueExtension();
        assertEq(uint256(_act(abi.encodeCall(AgentBudgetVault.revokeAgent, (agent)))), 0, "revoke runs at once");
        vm.warp(block.timestamp + 48 hours);
        vm.expectRevert(abi.encodeWithSelector(AgentBudgetVault.AgentRevokedSinceQueued.selector, agent));
        vault.executeQueued(n, extend);
    }

    function test_aWaitingLimitRaiseForARevokedAgentCantRun() public {
        bytes memory raise = abi.encodeCall(AgentBudgetVault.setTokenLimit, (agent, address(usdc), 200e6, 900e6));
        uint256 n = vault.nonce();
        _act(raise);
        vm.prank(owner);
        vault.revokeAgentNow(agent);
        vm.warp(block.timestamp + 48 hours);
        vm.expectRevert(abi.encodeWithSelector(AgentBudgetVault.AgentRevokedSinceQueued.selector, agent));
        vault.executeQueued(n, raise);
    }

    function test_ownerCanStillAddTheAgentBackOnPurpose() public {
        vm.prank(owner);
        vault.revokeAgentNow(agent);
        vm.warp(block.timestamp + 1);
        _actAndWait(abi.encodeCall(AgentBudgetVault.setAgent, (agent, uint64(START + 90 days))));
        vm.prank(agent);
        vault.pay(address(usdc), alice, 50e6);
        assertEq(usdc.balanceOf(alice), 50e6, "re-added agent spends");
    }

    function test_otherAgentsChangesStillRun() public {
        address agent2 = address(0xA6E48);
        vm.prank(owner);
        vault.revokeAgentNow(agent);
        _actAndWait(abi.encodeCall(AgentBudgetVault.setAgent, (agent2, uint64(START + 90 days))));
        (bool active,) = vault.agents(agent2);
        assertTrue(active, "another agent's change ran");
    }

    function test_factoryVersion() public view {
        assertEq(factory.VERSION(), 6, "factory version");
    }
}

/// An approval that reaches the vault long after the request must not be spent: otherwise a
/// stalled callback queue lets days of approvals land at once.
contract SharedStaleAnswerTest is SharedFixture {
    /// Feeds hub logs to the ledger but delivers none of its answers, as during an outage
    /// between Reactive Network and the vault's chain.
    function _ledgerOnly() internal {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 k; k < logs.length; ++k) {
            _feed(logs[k]);
        }
    }

    function test_answersHeldUpForDaysAreNotSpentAtOnce() public {
        // Five days of $400 requests, each approved by the ledger, none delivered.
        for (uint256 d; d < 5; ++d) {
            vm.warp(START + d * 1 days);
            _payA(400);
            _ledgerOnly();
        }
        assertEq(usdA.balanceOf(alice), 0, "nothing paid during the outage");

        // The outage ends and every held-up answer arrives at once.
        vm.warp(START + 4 days + 10 minutes);
        _relay();
        assertEq(usdA.balanceOf(alice), 400e6, "only the fresh request is paid");
    }

    function test_aStaleYesGivesTheBudgetBack() public {
        uint256 id = _payA(300);
        _ledgerOnly();
        vm.warp(START + 2 hours);
        _relay();
        assertEq(usdA.balanceOf(alice), 0, "late yes not spent");
        assertEq(uint256(vaultA.sharedSpend(id).kind), 0, "request closed");
        assertEq(ledger.spentToday(owner), 0, "the ledger got it back");
    }

    function test_aTimelyYesStillPays() public {
        _payA(300);
        _ledgerOnly();
        vm.warp(START + 59 minutes);
        _relay();
        assertEq(usdA.balanceOf(alice), 300e6, "paid");
    }

    function test_sharedFactoryVersion() public view {
        assertEq(factoryA.VERSION(), 7, "shared factory version");
    }
}
