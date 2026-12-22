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

/// A token with any number of decimals, for the launch-cap tests.
contract MockTokenDec is ERC20 {
    uint8 private immutable _d;

    constructor(uint8 d) ERC20("Dec", "DEC") {
        _d = d;
    }

    function decimals() public view override returns (uint8) {
        return _d;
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
        AgentBudgetVault(msg.sender).execute(
            token, amount, address(this), abi.encodeCall(this.bridge, (token, amount, address(0))), bytes32(0)
        );
    }
}

/// Pulls nothing, so its approval must not survive the call.
contract LazyRouter {
    function bridge(address, uint256, address) external {}
}

/// Stands in for the Stylus ML-DSA-44 verifier in local tests, which can't run Stylus.
/// A "signature" here is keccak256(publicKey, message, context), so it is bound to the
/// key, the exact message and the context just as a real signature is. The real
/// verifier's maths is tested separately in ../../pq-verifier.
contract MockPqVerifier {
    function sign(bytes memory publicKey, bytes memory message, bytes memory context)
        public
        pure
        returns (bytes memory)
    {
        return abi.encodePacked(keccak256(abi.encode(publicKey, message, context)));
    }

    function verifyWithContext(
        bytes calldata publicKey,
        bytes calldata message,
        bytes calldata context,
        bytes calldata signature
    ) external pure returns (bool) {
        return keccak256(signature) == keccak256(sign(publicKey, message, context));
    }

    function verify(bytes calldata publicKey, bytes calldata message, bytes calldata signature)
        external
        pure
        returns (bool)
    {
        return keccak256(signature) == keccak256(sign(publicKey, message, ""));
    }

    function keyHash(bytes calldata publicKey) external pure returns (bytes32) {
        return keccak256(publicKey);
    }
}

/// Pulls the full approval, then sends the same amount straight back, so the vault's balance
/// doesn't change. Used to check that the agent's budget still counts what was pulled.
contract RefundingRouter {
    function bridge(address token, uint256 amount, address) external {
        IERC20(token).transferFrom(msg.sender, address(this), amount);
        IERC20(token).transfer(msg.sender, amount);
    }
}

/// Stands in for Relay's depository, which AssetClaw's bridge deposits into: it pulls the
/// tokens from the caller and credits `depositor`, who gets them back if the order fails.
contract MockRelayDepository {
    mapping(address depositor => uint256) public credited;

    function depositErc20(address depositor, address token, uint256 amount, bytes32) external {
        IERC20(token).transferFrom(msg.sender, address(this), amount);
        credited[depositor] += amount;
    }
}
