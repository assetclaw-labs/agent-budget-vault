// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {VaultInvariantsTest, VaultHandler} from "../Invariants.t.sol";

/// Medusa (Trail of Bits' fuzzer) target. It builds the same vault and roles as the invariant
/// tests, lets Medusa call the agent, owner and attacker steps in random order, and checks the
/// same rules after every call. Run it with `npm run fuzz:medusa` (see medusa.json).
contract VaultMedusa {
    VaultInvariantsTest internal immutable t;
    VaultHandler internal immutable h;

    constructor() {
        t = new VaultInvariantsTest();
        t.setUp();
        h = t.handler();
    }

    // ---------------- steps Medusa calls ----------------

    function agentPays(uint256 amount, uint256 dt) external { h.agentPays(amount, dt); }
    function agentBridges(uint256 amount, uint256 dt, uint256 kind) external { h.agentBridges(amount, dt, kind); }
    function ownerLowersCaps(uint256 perPayment, uint256 perDay) external { h.ownerLowersCaps(perPayment, perDay); }
    function ownerRaisesCapAndTriesToSkipTheWait(uint256 newCap) external { h.ownerRaisesCapAndTriesToSkipTheWait(newCap); }
    function strangerPays(uint256 amount) external { h.strangerPays(amount); }
    function agentPaysUnknownWallet(uint256 amount) external { h.agentPaysUnknownWallet(amount); }
    function attackerRunsSetup(uint256 who, uint256 cap) external { h.attackerRunsSetup(who, cap); }
    function agentCallsTheToken(uint256 amount) external { h.agentCallsTheToken(amount); }
    function agentChangesItsOwnLimits(uint256 cap) external { h.agentChangesItsOwnLimits(cap); }
    function attackerSendsOwnerAction(uint256 which, bytes calldata sig) external { h.attackerSendsOwnerAction(which, sig); }
    function stolenWalletWithoutPqKey(uint256 which, bytes calldata sig) external { h.stolenWalletWithoutPqKey(which, sig); }
    function stolenWalletWithItsOwnPqKey(uint256 which) external { h.stolenWalletWithItsOwnPqKey(which); }
    function ownerQueuesExtension(uint256 days_) external { h.ownerQueuesExtension(days_); }
    function ownerRevokesTheAgent() external { h.ownerRevokesTheAgent(); }
    function anyoneRunsAWaitingExtension(uint256 which) external { h.anyoneRunsAWaitingExtension(which); }

    // ---------------- rules Medusa checks after every call ----------------

    function property_noAttackEverWorks() external view returns (bool) {
        try t.invariant_noAttackEverWorks() { return true; } catch { return false; }
    }

    function property_spendingNeverBeatsTheRefillingCap() external view returns (bool) {
        try t.invariant_spendingNeverBeatsTheRefillingCap() { return true; } catch { return false; }
    }

    function property_capsNeverGoUpWithoutTheWait() external view returns (bool) {
        try t.invariant_capsNeverGoUpWithoutTheWait() { return true; } catch { return false; }
    }

    function property_ownerSettingsNeverChange() external view returns (bool) {
        try t.invariant_ownerSettingsNeverChange() { return true; } catch { return false; }
    }

    function property_moneyOnlyReachesApprovedPlaces() external view returns (bool) {
        try t.invariant_moneyOnlyReachesApprovedPlaces() { return true; } catch { return false; }
    }

    function property_noApprovalIsLeftBehind() external view returns (bool) {
        try t.invariant_noApprovalIsLeftBehind() { return true; } catch { return false; }
    }
}
