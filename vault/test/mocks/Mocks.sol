// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {AgentBudgetVault} from "../../contracts/AgentBudgetVault.sol";

contract MockToken is ERC20 {
    constructor(string memory name, string memory symbol) ERC20(name, symbol) {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// Stands in for a bridge router: pulls tokens from the caller and sends them on.
contract MockRouter {
    function bridge(address token, uint256 amount, address to) external {
        IERC20(token).transferFrom(msg.sender, to, amount);
    }

    /// Pulls only half of what it was offered.
    function bridgeHalf(address token, uint256 amount, address to) external {
        IERC20(token).transferFrom(msg.sender, to, amount / 2);
    }

    function fail() external pure {
        revert("router failed");
    }
}

/// Stands in for a private-payout deposit: holds the tokens and pays out off-chain.
contract MockPrivacyDeposit {
    function deposit(address token, uint256 amount) external {
        IERC20(token).transferFrom(msg.sender, address(this), amount);
    }
}

/// Tries to pull twice what it was approved for.
contract GreedyRouter {
    function bridge(address token, uint256 amount, address to) external {
        IERC20(token).transferFrom(msg.sender, to, amount * 2);
    }
}

/// Tries to call back into the vault while the vault is calling it.
contract ReentrantRouter {
    function bridge(address token, uint256 amount, address) external {
        AgentBudgetVault(msg.sender).execute(token, amount, address(this), abi.encodeCall(this.bridge, (token, amount, address(0))), bytes32(0));
    }
}

/// Pulls nothing, so its approval must not survive the call.
contract LazyRouter {
    function bridge(address, uint256, address) external {}
}
