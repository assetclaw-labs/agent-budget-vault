// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {SharedInvariantsTest, SharedHandler} from "../SharedInvariants.t.sol";

/// Medusa target for the shared-budget vault: the same steps and rules as SharedInvariants.t.sol.
contract SharedMedusa {
    SharedInvariantsTest internal immutable t;
    SharedHandler internal immutable h;

    constructor() {
        t = new SharedInvariantsTest();
        t.setUp();
        h = t.handler();
    }

    // ---------------- steps Medusa calls ----------------

    function agentRequests(uint256 amount, uint256 dt) external { h.agentRequests(amount, dt); }
    function agentPaysDirectly(uint256 amount) external { h.agentPaysDirectly(amount); }
    function agentPaysAndGivesUpInTurn() external { h.agentPaysAndGivesUpInTurn(); }
    function ledgerAnswers(uint256 which, bool approved, uint256 dt) external { h.ledgerAnswers(which, approved, dt); }
    function anyoneGivesUpARequest(uint256 which) external { h.anyoneGivesUpARequest(which); }
    function ownerLowersTheCap(uint256 perDay) external { h.ownerLowersTheCap(perDay); }
    function ownerQueuesTheUnlink() external { h.ownerQueuesTheUnlink(); }
    function anyoneRunsTheUnlink() external { h.anyoneRunsTheUnlink(); }
    function waitALittle(uint256 dt) external { h.waitALittle(dt); }

    // ---------------- rules Medusa checks after every call ----------------

    function property_staleRequestsNeverBeatTheCap() external view returns (bool) {
        try t.invariant_staleRequestsNeverBeatTheCap() { return true; } catch { return false; }
    }

    function property_sharedSpendingNeverBeatsTheRefillingCap() external view returns (bool) {
        try t.invariant_sharedSpendingNeverBeatsTheRefillingCap() { return true; } catch { return false; }
    }

    function property_sharedMoneyOnlyReachesAlice() external view returns (bool) {
        try t.invariant_sharedMoneyOnlyReachesAlice() { return true; } catch { return false; }
    }
}
