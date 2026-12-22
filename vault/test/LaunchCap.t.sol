// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AgentBudgetVault} from "../contracts/AgentBudgetVault.sol";
import {AgentBudgetVaultFactory} from "../contracts/AgentBudgetVaultFactory.sol";
import {IPqVerifier} from "../contracts/IPqVerifier.sol";
import {LaunchRules} from "../contracts/LaunchRules.sol";
import {TestBase} from "./utils/TestBase.sol";
import {MockToken, MockTokenDec, MockRouter, MockPqVerifier} from "./mocks/Mocks.sol";

/// The launch cap: a factory-wide ceiling on what a vault may hold in stablecoins while
/// its agents can still spend, plus the list of stablecoins agents may use meanwhile.
contract LaunchCapTest is TestBase {
    uint256 constant CAP = 500e18; // $500

    MockPqVerifier pq;
    AgentBudgetVaultFactory factory;
    MockToken usdc; // 6 decimals
    MockTokenDec usdg; // 6 decimals
    MockTokenDec dai; // 18 decimals
    MockToken weth; // not a launch token
    MockRouter router;

    address owner = address(0xA11CE);
    address withdrawTo = address(0xB0B);
    address agent = address(0xA6E47);
    address alice = address(0xA1);
    bytes KEY = bytes("owner key");

    function setUp() public {
        vm.warp(1_800_000_000);
        pq = new MockPqVerifier();
        usdc = new MockToken("USD Coin", "USDC");
        usdg = new MockTokenDec(6);
        dai = new MockTokenDec(18);
        weth = new MockToken("Wrapped Ether", "WETH");
        router = new MockRouter();
        address[] memory tokens = new address[](3);
        tokens[0] = address(usdc);
        tokens[1] = address(usdg);
        tokens[2] = address(dai);
        factory = new AgentBudgetVaultFactory(IPqVerifier(address(pq)), CAP, tokens);
    }

    function _budget(address token) internal view returns (bytes[] memory a) {
        a = new bytes[](4);
        a[0] = abi.encodeCall(AgentBudgetVault.setAgent, (agent, uint64(block.timestamp + 30 days)));
        a[1] = abi.encodeCall(AgentBudgetVault.setTokenLimit, (agent, token, 100e6, 300e6));
        a[2] = abi.encodeCall(AgentBudgetVault.setRecipientAllowed, (alice, true));
        a[3] = abi.encodeCall(AgentBudgetVault.setCallAllowed, (address(router), MockRouter.bridge.selector, true));
    }

    function _vault() internal returns (AgentBudgetVault v) {
        vm.prank(owner);
        v = AgentBudgetVault(factory.createVaultWithSetup(keccak256(KEY), withdrawTo, address(0), _budget(address(usdc))));
    }

    function _owner(AgentBudgetVault v, bytes memory action) internal returns (bytes32) {
        bytes memory sig = pq.sign(KEY, abi.encodePacked(v.actionDigest(action, v.nonce())), v.PQ_CONTEXT());
        vm.prank(owner);
        return v.ownerAction(action, KEY, sig);
    }

    // ---------------- the factory and its rules ----------------

    function test_factoryAndVaultCarryTheRules() public {
        AgentBudgetVault v = _vault();
        assertEq(factory.VERSION(), 4, "version");
        assertEq(factory.launchCap(), CAP, "factory cap");
        assertEq(v.launchCap(), CAP, "vault cap");
        address[] memory t = v.launchTokens();
        assertEq(t.length, 3, "three launch tokens");
        assertEq(t[0], address(usdc), "first token");
        assertEq(factory.launchTokens().length, 3, "factory list");
        assertEq(address(v), factory.predictVault(owner, keccak256(KEY), withdrawTo, address(0)), "predicted address");
    }

    function test_badRulesAreRefused() public {
        IPqVerifier ver = IPqVerifier(address(pq));
        address[] memory none = new address[](0);
        address[] memory one = new address[](1);
        one[0] = address(usdc);

        vm.expectRevert(LaunchRules.BadLaunchRules.selector);
        new AgentBudgetVaultFactory(ver, CAP, none); // a cap with no tokens

        vm.expectRevert(LaunchRules.BadLaunchRules.selector);
        new AgentBudgetVaultFactory(ver, 0, one); // tokens with no cap

        address[] memory dup = new address[](2);
        dup[0] = address(usdc);
        dup[1] = address(usdc);
        vm.expectRevert(LaunchRules.BadLaunchRules.selector);
        new AgentBudgetVaultFactory(ver, CAP, dup);

        address[] memory zero = new address[](1);
        vm.expectRevert(LaunchRules.BadLaunchRules.selector);
        new AgentBudgetVaultFactory(ver, CAP, zero);

        address[] memory wallet = new address[](1);
        wallet[0] = address(0xBEEF);
        vm.expectRevert(LaunchRules.BadLaunchRules.selector);
        new AgentBudgetVaultFactory(ver, CAP, wallet); // not a contract

        address[] memory wide = new address[](1);
        wide[0] = address(new MockTokenDec(19));
        vm.expectRevert(LaunchRules.BadLaunchRules.selector);
        new AgentBudgetVaultFactory(ver, CAP, wide);

        address[] memory many = new address[](9);
        for (uint256 i; i < 9; ++i) many[i] = address(new MockTokenDec(6));
        vm.expectRevert(LaunchRules.BadLaunchRules.selector);
        new AgentBudgetVaultFactory(ver, CAP, many);
    }

    function test_noCapMeansNoLimitAndAnyToken() public {
        AgentBudgetVaultFactory open = new AgentBudgetVaultFactory(IPqVerifier(address(pq)), 0, new address[](0));
        vm.prank(owner);
        AgentBudgetVault v =
            AgentBudgetVault(open.createVaultWithSetup(keccak256(KEY), withdrawTo, address(0), _budget(address(weth))));
        weth.mint(address(v), 1_000_000e6);
        vm.prank(agent);
        v.pay(address(weth), alice, 100e6);
        assertEq(v.launchHeld(), 0, "nothing counted without a cap");
    }

    // ---------------- which tokens agents may get ----------------

    function test_firstBudgetCannotUseAnotherToken() public {
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(AgentBudgetVault.NotALaunchToken.selector, address(weth)));
        factory.createVaultWithSetup(keccak256(KEY), withdrawTo, address(0), _budget(address(weth)));
        assertEq(factory.vaultOf(owner), address(0), "nothing was created");
    }

    function test_laterBudgetCannotUseAnotherToken() public {
        AgentBudgetVault v = _vault();
        bytes memory add = abi.encodeCall(AgentBudgetVault.setTokenLimit, (agent, address(weth), 1e6, 2e6));
        uint256 n = v.nonce();
        _owner(v, add);
        vm.warp(block.timestamp + 48 hours);
        vm.expectRevert(abi.encodeWithSelector(AgentBudgetVault.NotALaunchToken.selector, address(weth)));
        v.executeQueued(n, add);
    }

    function test_removingAnyTokenStillWorks() public {
        AgentBudgetVault v = _vault();
        bytes memory remove = abi.encodeCall(AgentBudgetVault.setTokenLimit, (agent, address(weth), 0, 0));
        assertTrue(_owner(v, remove) == bytes32(0), "a removal runs at once");
    }

    // ---------------- the cap itself ----------------

    function test_agentSpendsUpToTheCap() public {
        AgentBudgetVault v = _vault();
        usdc.mint(address(v), 500e6); // exactly $500
        assertEq(v.launchHeld(), CAP, "held");
        vm.prank(agent);
        v.pay(address(usdc), alice, 100e6);
        assertEq(usdc.balanceOf(alice), 100e6, "paid at the cap");
    }

    function test_overTheCapAgentsStopUntilTheOwnerWithdraws() public {
        AgentBudgetVault v = _vault();
        usdc.mint(address(v), 500e6 + 1);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(AgentBudgetVault.OverLaunchCap.selector, CAP + 1e12, CAP));
        v.pay(address(usdc), alice, 1e6);

        bytes memory data = abi.encodeCall(MockRouter.bridge, (address(usdc), 1e6, alice));
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(AgentBudgetVault.OverLaunchCap.selector, CAP + 1e12, CAP));
        v.execute(address(usdc), 1e6, address(router), data, bytes32(0));

        // The owner takes the extra out at once, with no wait.
        assertTrue(_owner(v, abi.encodeCall(AgentBudgetVault.withdraw, (address(usdc), 1))) == bytes32(0), "withdraw now");
        assertEq(usdc.balanceOf(withdrawTo), 1, "the extra went to the owner's wallet");
        vm.prank(agent);
        v.pay(address(usdc), alice, 1e6);
        assertEq(usdc.balanceOf(alice), 1e6, "spending works again");
    }

    function test_capCountsAllLaunchStablecoinsTogether() public {
        AgentBudgetVault v = _vault();
        usdc.mint(address(v), 200e6); // $200, 6 decimals
        usdg.mint(address(v), 200e6); // $200, 6 decimals
        dai.mint(address(v), 100e18); // $100, 18 decimals
        assertEq(v.launchHeld(), CAP, "$500 in three coins");
        vm.prank(agent);
        v.pay(address(usdc), alice, 1e6);

        dai.mint(address(v), 2e18); // now $501 after the $1 payment
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(AgentBudgetVault.OverLaunchCap.selector, 501e18, CAP));
        v.pay(address(usdc), alice, 1e6);
    }

    function test_otherTokensDontCountTowardTheCap() public {
        AgentBudgetVault v = _vault();
        usdc.mint(address(v), 100e6);
        weth.mint(address(v), 1_000_000e6);
        assertEq(v.launchHeld(), 100e18, "only launch stablecoins count");
        vm.prank(agent);
        v.pay(address(usdc), alice, 1e6);
    }

    function testFuzz_agentsNeverSpendWhileOverTheCap(uint96 held, uint96 amount) public {
        AgentBudgetVault v = _vault();
        usdc.mint(address(v), held);
        amount = uint96(bound(amount, 1, 100e6));
        vm.prank(agent);
        if (uint256(held) * 1e12 > CAP) {
            vm.expectRevert(abi.encodeWithSelector(AgentBudgetVault.OverLaunchCap.selector, uint256(held) * 1e12, CAP));
            v.pay(address(usdc), alice, amount);
        } else if (amount > held) {
            vm.expectRevert();
            v.pay(address(usdc), alice, amount);
        } else {
            v.pay(address(usdc), alice, amount);
            assertEq(usdc.balanceOf(alice), amount, "paid under the cap");
        }
    }
}
