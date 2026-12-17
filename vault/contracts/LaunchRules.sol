// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";

/// @title LaunchRules
/// @notice The launch cap a factory gives every vault it makes, until an outside review.
/// `cap` is in dollars with 18 decimals (500e18 is $500). `tokens` are the dollar
/// stablecoins agents may use while the cap applies, at most MAX_TOKENS of them, each
/// counted as one dollar per whole token. A cap of zero means no launch cap and no token list.
library LaunchRules {
    uint256 internal constant MAX_TOKENS = 8;

    error BadLaunchRules();

    /// @notice Reverts unless the rules are sound.
    function check(uint256 cap, address[] memory tokens) internal view {
        if (cap == 0) {
            if (tokens.length != 0) revert BadLaunchRules();
            return;
        }
        if (tokens.length == 0 || tokens.length > MAX_TOKENS) revert BadLaunchRules();
        for (uint256 i; i < tokens.length; ++i) {
            address t = tokens[i];
            if (t == address(0) || t.code.length == 0) revert BadLaunchRules();
            for (uint256 j; j < i; ++j) {
                if (tokens[j] == t) revert BadLaunchRules();
            }
            if (IERC20Metadata(t).decimals() > 18) revert BadLaunchRules();
        }
    }

    /// @notice The factor that turns `token` amounts into dollars with 18 decimals.
    function scaleOf(address token) internal view returns (uint256) {
        return 10 ** (18 - uint256(IERC20Metadata(token).decimals()));
    }
}
