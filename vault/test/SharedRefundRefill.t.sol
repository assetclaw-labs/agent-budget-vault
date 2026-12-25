// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AgentBudgetVault} from "../contracts/AgentBudgetVault.sol";
import {SharedAgentBudgetVault} from "../contracts/shared/SharedAgentBudgetVault.sol";
import {SharedFixture} from "./SharedBudget.t.sol";

/// Dec 25 audit, second round: a request held for a long time used to give its whole amount
/// back when it expired, though the agent's cap had already refilled meanwhile. After unlinking,
/// paying directly and expiring stale requests in turn let an agent spend far past its daily cap
/// in one block.
contract SharedRefundRefillTest is SharedFixture {
    /// Tries a direct $400 payment from vault A; true if it went through.
    function _tryPay() internal returns (bool ok) {
        vm.prank(agent);
        (ok,) = address(vaultA).call(abi.encodeCall(AgentBudgetVault.pay, (address(usdA), alice, 400e6)));
    }

    function test_staleRequestsCantBeTurnedIntoFreshBudget() public {
        // Unlinking waits 48 hours; queue it now.
        uint256 n = vaultA.nonce();
        bytes memory unlink = abi.encodeCall(SharedAgentBudgetVault.setSharedBudget, (0));
        _act(vaultA, unlink);

        // Four $400 requests while linked, spread out so the $600 daily cap allows each one.
        // Reactive never answers them (the ledger is never fed).
        uint256[4] memory ids;
        uint256[4] memory at = [uint256(0), 16 hours, 32 hours, 47 hours];
        for (uint256 i; i < 4; ++i) {
            vm.warp(START + at[i]);
            ids[i] = _payA(400);
        }
        vm.recordLogs(); // drop the hub logs: the ledger stays silent

        // After the unlink runs, the agent pays directly and gives up a stale request in turn,
        // all in one block.
        vm.warp(START + 48 hours + 1 hours);
        vaultA.executeQueued(n, unlink);
        uint256 before = usdA.balanceOf(alice);
        for (uint256 i; i < 4; ++i) {
            _tryPay();
            vaultA.expireSharedSpend(ids[i]);
        }
        _tryPay();
        uint256 spent = usdA.balanceOf(alice) - before;
        assertTrue(spent <= 600e6, "never more than one day's cap in one block");
    }

    function test_aQuickRefusalStillGivesTheWholeAmountBack() public {
        _payA(300);
        _payB(300);
        _relay(); // same block: B is refused
        assertEq(vaultB.available(agent, address(usdB)), 600e18, "full refund");
    }

    function test_anExpiryGivesBackOnlyWhatHasntRefilled() public {
        uint256 id = _payA(300);
        vm.warp(START + 12 hours); // half a day: $300 of the $600 cap has refilled
        vaultA.expireSharedSpend(id);
        assertEq(vaultA.available(agent, address(usdA)), 600e6, "back to the full cap, not past it");
    }

    /// Any spread of held requests, unlinked and then expired in a burst between direct
    /// payments: one block never pays out more than the daily cap.
    function testFuzz_staleRequestsNeverBeatTheCap(uint32 a, uint32 b, uint32 c, uint32 d) public {
        uint256 n = vaultA.nonce();
        bytes memory unlink = abi.encodeCall(SharedAgentBudgetVault.setSharedBudget, (0));
        _act(vaultA, unlink);
        uint256[4] memory gaps = [uint256(a) % 16 hours, uint256(b) % 16 hours, uint256(c) % 16 hours, uint256(d) % 16 hours];
        uint256[] memory ids = new uint256[](4);
        uint256 made;
        uint256 t = START;
        for (uint256 i; i < 4; ++i) {
            t += gaps[i];
            if (t > START + 47 hours) break;
            vm.warp(t);
            vm.prank(agent);
            try vaultA.requestSharedPay(address(usdA), alice, 400e6) returns (uint256 id) { ids[made++] = id; } catch {}
        }
        vm.recordLogs();
        vm.warp(START + 49 hours);
        vaultA.executeQueued(n, unlink);
        uint256 before = usdA.balanceOf(alice);
        for (uint256 i; i < made; ++i) {
            _tryPay();
            vaultA.expireSharedSpend(ids[i]);
        }
        _tryPay();
        _tryPay();
        assertTrue(usdA.balanceOf(alice) - before <= 600e6, "never more than one day's cap in one block");
    }

    // ---------------- lowering the cap while requests wait (audit, third round) ----------------

    /// Tries a direct payment of `amount` from vault A; true if it went through.
    function _tryPayAmount(uint256 amount) internal returns (bool ok) {
        vm.prank(agent);
        (ok,) = address(vaultA).call(abi.encodeCall(AgentBudgetVault.pay, (address(usdA), alice, amount)));
    }

    /// Four $400 requests a day's cap apart, the owner lowers the cap to `newCap` dollars, the
    /// unlink runs, then direct payments and expiries in turn in one block. Returns what was paid.
    function _lowerThenBurst(uint256 newCap) internal returns (uint256 spent) {
        uint256 n = vaultA.nonce();
        bytes memory unlink = abi.encodeCall(SharedAgentBudgetVault.setSharedBudget, (0));
        _act(vaultA, unlink);
        uint256[4] memory ids;
        uint256[4] memory at = [uint256(0), 16 hours, 32 hours, 47 hours];
        for (uint256 i; i < 4; ++i) {
            vm.warp(START + at[i]);
            ids[i] = _payA(400);
        }
        vm.recordLogs();
        vm.warp(START + 48 hours + 1 hours);
        // Lowering takes effect at once.
        _act(vaultA, abi.encodeCall(AgentBudgetVault.setTokenLimit, (agent, address(usdA), uint128(newCap * 1e6), uint128(newCap * 1e6))));
        vaultA.executeQueued(n, unlink);
        uint256 before = usdA.balanceOf(alice);
        for (uint256 i; i < 4; ++i) {
            _tryPayAmount(newCap * 1e6);
            vaultA.expireSharedSpend(ids[i]);
        }
        _tryPayAmount(newCap * 1e6);
        spent = usdA.balanceOf(alice) - before;
    }

    function test_loweringTheCapToSixtyDoesntGrowTheRefund() public {
        assertTrue(_lowerThenBurst(60) <= 60e6, "never more than the lowered cap in one block");
    }

    function test_loweringTheCapToTwentyDoesntGrowTheRefund() public {
        assertTrue(_lowerThenBurst(20) <= 20e6, "never more than the lowered cap in one block");
    }

    /// Any lowered cap: one block never pays out more than it.
    function testFuzz_aLoweredCapIsNeverBeaten(uint16 newCap) public {
        uint256 cap = bound(newCap, 1, 600);
        assertTrue(_lowerThenBurst(cap) <= cap * 1e6, "never more than the lowered cap in one block");
    }

    /// The saved cap is the one in force when the request was made.
    function test_aRequestRemembersTheCapItWasMadeUnder() public {
        uint256 id = _payA(100);
        assertEq(uint256(vaultA.sharedSpend(id).perDayAtRequest), 600e6, "saved cap");
    }
}
