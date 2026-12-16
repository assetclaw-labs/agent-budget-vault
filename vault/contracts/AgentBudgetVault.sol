// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title AgentBudgetVault
/// @notice Holds an owner's stablecoins and lets AI agents spend them only inside
/// limits the owner set: a cap per payment, a daily cap that refills over 24 hours,
/// an expiry, a token list, approved contracts and functions, and approved wallets.
/// Agents sign with their own keys. The owner can withdraw at any time, only to the
/// wallet fixed when the vault was made.
/// @dev Week 2 build: the owner acts with a normal wallet signature. Week 3 puts every
/// change that loosens limits behind a 48-hour timelock and a post-quantum (ML-DSA-44)
/// owner signature. Unaudited. Do not deposit real funds.
contract AgentBudgetVault is ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Agent {
        bool active;
        uint64 expiry;
    }

    /// @notice Limits for one agent and one token. A perDay of zero means the token is not allowed.
    struct TokenLimit {
        uint128 perPayment;
        uint128 perDay;
    }

    /// @dev `used` drains back to zero at perDay per 24 hours (a refilling budget), so a
    /// stolen agent key can take at most the daily cap at once.
    struct Usage {
        uint64 updatedAt;
        uint192 used;
    }

    uint256 private constant DAY = 1 days;

    address public immutable owner;
    /// @notice The only wallet withdrawals can go to.
    address public immutable withdrawTo;
    /// @notice Optional address that can pause agent spending and nothing else.
    address public guardian;
    bool public paused;
    /// @notice Salted Merkle root of the owner's private recipient list. Never checked
    /// on-chain: AssetClaw's server checks private payouts against it, and every private
    /// payout's reference is emitted so the owner can audit it.
    bytes32 public privateRecipientsRoot;

    mapping(address agent => Agent) public agents;
    mapping(address agent => mapping(address token => TokenLimit)) public limits;
    mapping(address agent => mapping(address token => Usage)) internal _usage;
    mapping(address target => mapping(bytes4 selector => bool)) public allowedCalls;
    mapping(address recipient => bool) public allowedRecipients;

    event AgentSet(address indexed agent, uint64 expiry);
    event AgentRevoked(address indexed agent);
    event TokenLimitSet(address indexed agent, address indexed token, uint128 perPayment, uint128 perDay);
    event CallAllowed(address indexed target, bytes4 indexed selector, bool allowed);
    event RecipientAllowed(address indexed recipient, bool allowed);
    event PrivateRecipientsRootSet(bytes32 root);
    event GuardianSet(address indexed guardian);
    event Paused(address indexed by);
    event Unpaused();
    event Withdrawn(address indexed token, address indexed to, uint256 amount);
    event AgentPaid(address indexed agent, address indexed token, address indexed to, uint256 amount);
    event AgentCalled(
        address indexed agent, address indexed target, bytes4 selector, address token, uint256 spent, bytes32 ref
    );

    error NotOwner();
    error NotOwnerOrGuardian();
    error ZeroAddress();
    error BadAddress();
    error VaultPaused();
    error NotAnAgent(address agent);
    error AgentExpired(address agent);
    error BadExpiry();
    error TokenNotAllowed(address token);
    error BadLimits();
    error ZeroAmount();
    error OverPaymentCap(uint256 amount, uint256 cap);
    error OverDailyCap(uint256 amount, uint256 available);
    error RecipientNotAllowed(address recipient);
    error CallNotAllowed(address target, bytes4 selector);
    error NotAContract(address target);
    error SpentTooMuch(uint256 spent, uint256 amount);

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(address owner_, address withdrawTo_, address guardian_) {
        if (owner_ == address(0) || withdrawTo_ == address(0)) revert ZeroAddress();
        if (withdrawTo_ == address(this)) revert BadAddress();
        owner = owner_;
        withdrawTo = withdrawTo_;
        guardian = guardian_;
        emit GuardianSet(guardian_);
    }

    // ------------------------------------------------------------------
    // Agent spending
    // ------------------------------------------------------------------

    /// @notice An agent pays an approved wallet directly.
    function pay(address token, address to, uint256 amount) external nonReentrant {
        if (!allowedRecipients[to]) revert RecipientNotAllowed(to);
        _useBudget(msg.sender, token, amount);
        IERC20(token).safeTransfer(to, amount);
        emit AgentPaid(msg.sender, token, to, amount);
    }

    /// @notice An agent calls an approved contract function (for example a bridge router
    /// or a private-payout deposit), letting it pull at most `amount` of `token`.
    /// @dev The approval is exact and reset to zero after the call. Whatever the target
    /// did not pull goes back into the agent's daily budget. `ref` is a reference the
    /// caller chooses, for example keccak256(orderId, recipientsRoot) for a private payout.
    function execute(address token, uint256 amount, address target, bytes calldata data, bytes32 ref)
        external
        nonReentrant
        returns (uint256 spent)
    {
        if (data.length < 4) revert CallNotAllowed(target, bytes4(0));
        bytes4 selector = bytes4(data[:4]);
        if (!allowedCalls[target][selector]) revert CallNotAllowed(target, selector);
        // Never let an agent call a token or the vault itself, even if allowlisted by mistake.
        if (target == token || target == address(this)) revert CallNotAllowed(target, selector);

        _useBudget(msg.sender, token, amount);
        spent = _callWithExactApproval(IERC20(token), amount, target, data);
        if (spent < amount) _refundBudget(msg.sender, token, amount - spent);

        emit AgentCalled(msg.sender, target, selector, token, spent, ref);
    }

    /// @notice How much `agent` can still spend of `token` right now.
    function available(address agent, address token) external view returns (uint256) {
        TokenLimit memory l = limits[agent][token];
        uint256 used = _currentUsed(agent, token, l.perDay);
        return used >= l.perDay ? 0 : l.perDay - used;
    }

    // ------------------------------------------------------------------
    // Owner
    // ------------------------------------------------------------------

    /// @notice Withdraw to the preset wallet. Works while paused.
    function withdraw(address token, uint256 amount) external onlyOwner nonReentrant {
        IERC20(token).safeTransfer(withdrawTo, amount);
        emit Withdrawn(token, withdrawTo, amount);
    }

    /// @dev Loosens: moves behind the timelock in week 3.
    function setAgent(address agent, uint64 expiry) external onlyOwner {
        if (agent == address(0)) revert ZeroAddress();
        if (agent == owner || agent == address(this)) revert BadAddress();
        if (expiry <= block.timestamp) revert BadExpiry();
        agents[agent] = Agent({active: true, expiry: expiry});
        emit AgentSet(agent, expiry);
    }

    /// @notice Tightens, so it takes effect at once.
    function revokeAgent(address agent) external onlyOwner {
        delete agents[agent];
        emit AgentRevoked(agent);
    }

    /// @notice Set an agent's caps for a token. perDay of zero removes the token.
    /// @dev Raising caps loosens: moves behind the timelock in week 3.
    function setTokenLimit(address agent, address token, uint128 perPayment, uint128 perDay) external onlyOwner {
        if (token == address(0)) revert ZeroAddress();
        if (perPayment > perDay) revert BadLimits();
        limits[agent][token] = TokenLimit({perPayment: perPayment, perDay: perDay});
        emit TokenLimitSet(agent, token, perPayment, perDay);
    }

    /// @dev Allowing loosens: moves behind the timelock in week 3.
    function setCallAllowed(address target, bytes4 selector, bool allowed) external onlyOwner {
        if (allowed) {
            if (target == address(this)) revert BadAddress();
            if (target.code.length == 0) revert NotAContract(target);
        }
        allowedCalls[target][selector] = allowed;
        emit CallAllowed(target, selector, allowed);
    }

    /// @dev Allowing loosens: moves behind the timelock in week 3.
    function setRecipientAllowed(address recipient, bool allowed) external onlyOwner {
        if (recipient == address(0)) revert ZeroAddress();
        if (recipient == address(this)) revert BadAddress();
        allowedRecipients[recipient] = allowed;
        emit RecipientAllowed(recipient, allowed);
    }

    function setPrivateRecipientsRoot(bytes32 root) external onlyOwner {
        privateRecipientsRoot = root;
        emit PrivateRecipientsRootSet(root);
    }

    function setGuardian(address guardian_) external onlyOwner {
        guardian = guardian_;
        emit GuardianSet(guardian_);
    }

    /// @notice Stop all agent spending. The owner or the guardian can pause.
    function pause() external {
        if (msg.sender != owner && msg.sender != guardian) revert NotOwnerOrGuardian();
        paused = true;
        emit Paused(msg.sender);
    }

    /// @notice Only the owner can resume agent spending.
    function unpause() external onlyOwner {
        paused = false;
        emit Unpaused();
    }

    // ------------------------------------------------------------------
    // Internal
    // ------------------------------------------------------------------

    function _useBudget(address agent, address token, uint256 amount) internal {
        if (paused) revert VaultPaused();
        Agent memory a = agents[agent];
        if (!a.active) revert NotAnAgent(agent);
        if (block.timestamp >= a.expiry) revert AgentExpired(agent);
        TokenLimit memory l = limits[agent][token];
        if (l.perDay == 0) revert TokenNotAllowed(token);
        if (amount == 0) revert ZeroAmount();
        if (amount > l.perPayment) revert OverPaymentCap(amount, l.perPayment);

        uint256 used = _currentUsed(agent, token, l.perDay);
        uint256 left = used >= l.perDay ? 0 : l.perDay - used;
        if (amount > left) revert OverDailyCap(amount, left);

        _usage[agent][token] = Usage({updatedAt: uint64(block.timestamp), used: uint192(used + amount)});
    }

    /// @dev Approves exactly `amount`, makes the call, resets the approval to zero and
    /// returns how much of the token actually left the vault.
    function _callWithExactApproval(IERC20 token, uint256 amount, address target, bytes calldata data)
        internal
        returns (uint256 spent)
    {
        uint256 balanceBefore = token.balanceOf(address(this));
        token.forceApprove(target, amount);
        (bool ok, bytes memory ret) = target.call(data);
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 32), mload(ret))
            }
        }
        token.forceApprove(target, 0);
        uint256 balanceAfter = token.balanceOf(address(this));
        spent = balanceBefore > balanceAfter ? balanceBefore - balanceAfter : 0;
        if (spent > amount) revert SpentTooMuch(spent, amount);
    }

    function _refundBudget(address agent, address token, uint256 amount) internal {
        Usage storage u = _usage[agent][token];
        u.used = amount >= u.used ? 0 : uint192(u.used - amount);
    }

    /// @dev Usage after draining at perDay per 24 hours since the last update.
    function _currentUsed(address agent, address token, uint256 perDay) internal view returns (uint256) {
        Usage memory u = _usage[agent][token];
        uint256 drained = (block.timestamp - u.updatedAt) * perDay / DAY;
        return drained >= u.used ? 0 : u.used - drained;
    }
}
