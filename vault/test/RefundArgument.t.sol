// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AgentBudgetVault} from "../contracts/AgentBudgetVault.sol";
import {AgentBudgetVaultFactory} from "../contracts/AgentBudgetVaultFactory.sol";
import {IPqVerifier} from "../contracts/IPqVerifier.sol";
import {VaultFixture} from "./AgentBudgetVault.t.sol";
import {MockRelayDepository, MockRouter, MockToken, MockPqVerifier} from "./mocks/Mocks.sol";

/// The refund check: for an approved deposit, the argument that names who gets the money
/// back must be the vault or the owner's wallet, never the agent.
contract RefundArgumentTest is VaultFixture {
    MockRelayDepository relay;
    bytes4 constant DEPOSIT = MockRelayDepository.depositErc20.selector;

    function setUp() public override {
        super.setUp();
        relay = new MockRelayDepository();
        _actAndWait(abi.encodeCall(AgentBudgetVault.setCallAllowed, (address(relay), DEPOSIT, true)));
        // Turning the check on tightens things, so it runs at once.
        bytes32 id = _act(abi.encodeCall(AgentBudgetVault.setRefundArgument, (address(relay), DEPOSIT, uint8(1))));
        assertTrue(id == bytes32(0), "check on at once");
        assertEq(uint256(vault.refundArgument(address(relay), DEPOSIT)), 1, "check set");
    }

    function _deposit(address depositor) internal returns (uint256) {
        bytes memory data = abi.encodeCall(MockRelayDepository.depositErc20, (depositor, address(usdc), 20e6, bytes32("t")));
        vm.prank(agent);
        return vault.execute(address(usdc), 20e6, address(relay), data, bytes32("t"));
    }

    function test_refundToVaultIsAllowed() public {
        assertEq(_deposit(address(vault)), 20e6, "spent");
        assertEq(relay.credited(address(vault)), 20e6, "vault credited");
    }

    function test_refundToOwnerIsAllowed() public {
        assertEq(_deposit(owner), 20e6, "spent");
        assertEq(relay.credited(owner), 20e6, "owner credited");
    }

    function test_agentCannotNameItselfForRefund() public {
        bytes memory data = abi.encodeCall(MockRelayDepository.depositErc20, (agent, address(usdc), 20e6, bytes32("t")));
        uint256 before = vault.available(agent, address(usdc));
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(AgentBudgetVault.RefundNotToVaultOrOwner.selector, agent));
        vault.execute(address(usdc), 20e6, address(relay), data, bytes32("t"));
        assertEq(vault.available(agent, address(usdc)), before, "budget untouched");
        assertEq(usdc.balanceOf(address(relay)), 0, "nothing moved");
    }

    function test_anyOtherAddressIsRefused() public {
        bytes memory data = abi.encodeCall(MockRelayDepository.depositErc20, (mallory, address(usdc), 20e6, bytes32("t")));
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(AgentBudgetVault.RefundNotToVaultOrOwner.selector, mallory));
        vault.execute(address(usdc), 20e6, address(relay), data, bytes32("t"));
    }

    function test_dirtyAddressWordIsRefused() public {
        // The owner's address with junk in the top 12 bytes must not pass as the owner.
        bytes memory data = abi.encodeCall(MockRelayDepository.depositErc20, (owner, address(usdc), 20e6, bytes32("t")));
        data[4] = 0x01;
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(AgentBudgetVault.RefundNotToVaultOrOwner.selector, address(0)));
        vault.execute(address(usdc), 20e6, address(relay), data, bytes32("t"));
    }

    function test_shortCallIsRefused() public {
        bytes memory data = abi.encodePacked(DEPOSIT, bytes16(0));
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(AgentBudgetVault.RefundNotToVaultOrOwner.selector, address(0)));
        vault.execute(address(usdc), 20e6, address(relay), data, bytes32("t"));
    }

    function test_checkFollowsAChangeOfOwner() public {
        address newOwner = address(0x0E1);
        _actAndWait(abi.encodeCall(AgentBudgetVault.setOwner, (newOwner)));
        bytes memory data = abi.encodeCall(MockRelayDepository.depositErc20, (owner, address(usdc), 20e6, bytes32("t")));
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(AgentBudgetVault.RefundNotToVaultOrOwner.selector, owner));
        vault.execute(address(usdc), 20e6, address(relay), data, bytes32("t"));
        assertEq(_deposit(newOwner), 20e6, "new owner accepted");
    }

    function test_otherCallsAreNotChecked() public {
        bytes memory data = abi.encodeCall(MockRouter.bridge, (address(usdc), 10e6, alice));
        vm.prank(agent);
        assertEq(vault.execute(address(usdc), 10e6, address(router), data, bytes32(0)), 10e6, "unchecked call works");
    }

    function test_removingTheCheckWaits48Hours() public {
        bytes memory off = abi.encodeCall(AgentBudgetVault.setRefundArgument, (address(relay), DEPOSIT, uint8(0)));
        uint256 n = vault.nonce();
        bytes32 id = _act(off);
        assertTrue(id != bytes32(0), "queued");
        assertEq(uint256(vault.refundArgument(address(relay), DEPOSIT)), 1, "still on during the wait");
        vm.warp(block.timestamp + 48 hours);
        vault.executeQueued(n, off);
        assertEq(uint256(vault.refundArgument(address(relay), DEPOSIT)), 0, "off after the wait");
    }

    function test_movingTheCheckWaits48Hours() public {
        bytes32 id = _act(abi.encodeCall(AgentBudgetVault.setRefundArgument, (address(relay), DEPOSIT, uint8(2))));
        assertTrue(id != bytes32(0), "queued");
        assertEq(uint256(vault.refundArgument(address(relay), DEPOSIT)), 1, "unchanged during the wait");
    }

    function test_onlyTheVaultItselfCanSetTheCheck() public {
        vm.prank(owner);
        vm.expectRevert(AgentBudgetVault.NotSelf.selector);
        vault.setRefundArgument(address(relay), DEPOSIT, 0);
    }

    function testFuzz_onlyVaultOrOwnerPasses(address depositor) public {
        bytes memory data =
            abi.encodeCall(MockRelayDepository.depositErc20, (depositor, address(usdc), 1e6, bytes32("t")));
        vm.prank(agent);
        if (depositor == address(vault) || depositor == owner) {
            vault.execute(address(usdc), 1e6, address(relay), data, bytes32("t"));
            assertEq(relay.credited(depositor), 1e6, "credited");
        } else {
            vm.expectRevert(abi.encodeWithSelector(AgentBudgetVault.RefundNotToVaultOrOwner.selector, depositor));
            vault.execute(address(usdc), 1e6, address(relay), data, bytes32("t"));
        }
    }
}

/// The check can be part of the first budget at creation, so a new vault never has a
/// moment where the bridge is allowed without it.
contract RefundArgumentSetupTest is VaultFixture {
    function test_firstBudgetCanTurnOnTheCheck() public {
        AgentBudgetVaultFactory f = new AgentBudgetVaultFactory(IPqVerifier(address(new MockPqVerifier())), 0, new address[](0));
        MockRelayDepository relay = new MockRelayDepository();
        bytes4 dep = MockRelayDepository.depositErc20.selector;
        bytes[] memory a = new bytes[](2);
        a[0] = abi.encodeCall(AgentBudgetVault.setCallAllowed, (address(relay), dep, true));
        a[1] = abi.encodeCall(AgentBudgetVault.setRefundArgument, (address(relay), dep, uint8(1)));
        address someone = address(0x5E7);
        vm.prank(someone);
        AgentBudgetVault v = AgentBudgetVault(f.createVaultWithSetup(keccak256("k"), withdrawTo, address(0), a));
        assertTrue(v.allowedCalls(address(relay), dep), "bridge allowed");
        assertEq(uint256(v.refundArgument(address(relay), dep)), 1, "check on from the start");
    }
}
