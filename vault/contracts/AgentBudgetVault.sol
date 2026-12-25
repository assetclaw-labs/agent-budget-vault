// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IPqVerifier} from "./IPqVerifier.sol";
import {LaunchRules} from "./LaunchRules.sol";

/// @title AgentBudgetVault
/// @notice Holds an owner's stablecoins and lets AI agents spend them only inside
/// limits the owner set: a cap per payment, a daily cap that refills over 24 hours,
/// an expiry, a token list, approved contracts and functions, and approved wallets.
///
/// The owner has two keys: a normal wallet and a post-quantum ML-DSA-44 key. Every
/// owner action needs both: it is sent from the wallet and carries an ML-DSA-44
/// signature, checked on-chain by the pq-verifier Stylus contract. Changes that
/// tighten limits (or withdraw to the preset wallet) take effect at once. Changes
/// that loosen limits wait 48 hours, and the owner or the guardian can cancel them
/// in that time. If one key is lost, the other can replace it after 14 days, and
/// either key or the guardian can cancel that.
///
/// The one exception to the wait is the first budget: the factory can apply agents,
/// limits and approved wallets in the same transaction that creates the vault, while it
/// is still empty. After that transaction, every loosening change waits 48 hours.
///
/// A vault can also carry a launch cap, fixed by its factory and never changeable:
/// while the vault holds more than the cap in its launch stablecoins, agents can't spend,
/// and agents can only be given those stablecoins. The owner can always withdraw. A
/// deposit is a plain transfer the vault can't refuse, so the cap limits what agents can
/// reach, and anything above it can only go back to the owner's wallet.
/// @dev Unaudited. Do not deposit real funds.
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

    struct Queued {
        uint64 eta;
        bytes4 selector;
    }

    enum RecoveryKind {
        None,
        PqKey, // the wallet replaces a lost post-quantum key
        Wallet // the post-quantum key replaces a lost wallet
    }

    struct Recovery {
        RecoveryKind kind;
        uint64 eta;
        bytes32 value;
    }

    uint256 private constant DAY = 1 days;
    uint256 public constant LOOSEN_DELAY = 48 hours;
    uint256 public constant QUEUE_GRACE = 14 days;
    uint256 public constant RECOVERY_DELAY = 14 days;

    /// @notice Domain context for every ML-DSA-44 signature the vault accepts.
    bytes public constant PQ_CONTEXT = "AssetClaw agent vault v1";
    bytes32 public constant OP_ACTION = keccak256("OWNER_ACTION");
    bytes32 public constant OP_WALLET_RECOVERY = keccak256("START_WALLET_RECOVERY");
    bytes32 public constant OP_CANCEL_RECOVERY = keccak256("CANCEL_RECOVERY");

    IPqVerifier public immutable verifier;
    /// @notice The contract that created this vault. Only it can apply the first budget,
    /// and only in the transaction that creates the vault.
    address public immutable factory;
    /// @notice Launch cap in dollars with 18 decimals. Zero means no cap.
    uint256 public immutable launchCap;
    address[] internal _launchTokens;
    /// @dev 10**(18 - decimals) for each launch token; zero for any other token.
    mapping(address token => uint256 scale) internal _launchScale;

    address public owner;
    /// @notice keccak256 of the owner's 1312-byte ML-DSA-44 public key.
    bytes32 public pqKeyHash;
    /// @notice Counts post-quantum signatures used, so none can be replayed.
    uint256 public nonce;
    /// @notice The only wallet withdrawals can go to.
    address public withdrawTo;
    /// @notice Optional address that can pause and cancel pending changes, and nothing else.
    address public guardian;
    bool public paused;
    /// @notice Salted Merkle root of the owner's private recipient list. Never checked
    /// on-chain: AssetClaw's server checks private payouts against it, and every private
    /// payout's reference is emitted so the owner can audit it.
    bytes32 public privateRecipientsRoot;
    /// @notice True once the first budget was applied, or can no longer be.
    bool public initialSetupDone;

    mapping(address agent => Agent) public agents;
    mapping(address agent => mapping(address token => TokenLimit)) public limits;
    mapping(address agent => mapping(address token => Usage)) internal _usage;
    mapping(address target => mapping(bytes4 selector => bool)) public allowedCalls;
    /// @notice For an approved call, which argument names who gets the money back if the
    /// call fails later, counted from 1 (for example 1 for a deposit's depositor). Zero
    /// means no check. When set, that argument must be this vault or the owner's wallet, so
    /// an agent that writes its own call can't name itself for a refund.
    mapping(address target => mapping(bytes4 selector => uint8 argument)) public refundArgument;
    mapping(address recipient => bool) public allowedRecipients;
    mapping(bytes32 id => Queued) public queued;
    /// @notice When each agent was last revoked. A change for that agent queued at or before this
    /// time can never run, so a revoked agent can't come back through an extension or a raised
    /// limit that was already waiting. Adding it back on purpose means queuing a new change.
    mapping(address agent => uint64) public revokedAt;
    Recovery public recovery;

    event AgentSet(address indexed agent, uint64 expiry);
    event AgentRevoked(address indexed agent);
    event TokenLimitSet(address indexed agent, address indexed token, uint128 perPayment, uint128 perDay);
    event CallAllowed(address indexed target, bytes4 indexed selector, bool allowed);
    event RefundArgumentSet(address indexed target, bytes4 indexed selector, uint8 argument);
    event RecipientAllowed(address indexed recipient, bool allowed);
    event PrivateRecipientsRootSet(bytes32 root);
    event GuardianSet(address indexed guardian);
    event WithdrawToSet(address indexed withdrawTo);
    event OwnerSet(address indexed owner);
    event PqKeySet(bytes32 keyHash);
    event Paused(address indexed by);
    event Unpaused();
    event Withdrawn(address indexed token, address indexed to, uint256 amount);
    event AgentPaid(address indexed agent, address indexed token, address indexed to, uint256 amount);
    event AgentCalled(
        address indexed agent, address indexed target, bytes4 selector, address token, uint256 spent, bytes32 ref
    );
    event ActionQueued(bytes32 indexed id, uint256 indexed nonce, uint64 eta, bytes action);
    event ActionExecuted(bytes32 indexed id);
    event ActionCancelled(bytes32 indexed id, address indexed by);
    event RecoveryStarted(RecoveryKind kind, bytes32 value, uint64 eta);
    event RecoveryCancelled(address indexed by);
    event RecoveryFinished(RecoveryKind kind, bytes32 value);
    event InitialSetup(uint256 actions);

    error NotOwner();
    error NotSelf();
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
    error RefundNotToVaultOrOwner(address refundTo);
    error NotAContract(address target);
    error SpentTooMuch(uint256 spent, uint256 amount);
    error WrongPqKey();
    error BadPqSignature();
    error UnknownAction(bytes4 selector);
    error NotQueued(bytes32 id);
    error TooEarly(uint64 eta);
    error Stale(uint64 eta);
    error GuardianCannotCancel();
    error RecoveryPending();
    error NoRecovery();
    error NotFactory();
    error SetupClosed();
    error OverLaunchCap(uint256 held, uint256 cap);
    error NotALaunchToken(address token);
    error NotASetupAction(bytes4 selector);
    error AgentRevokedSinceQueued(address agent);

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    /// @dev Settings change only through ownerAction or executeQueued, which call the
    /// vault itself after the checks.
    modifier onlySelf() {
        if (msg.sender != address(this)) revert NotSelf();
        _;
    }

    constructor(
        address owner_,
        bytes32 pqKeyHash_,
        IPqVerifier verifier_,
        address withdrawTo_,
        address guardian_,
        uint256 launchCap_,
        address[] memory launchTokens_
    ) {
        if (owner_ == address(0) || withdrawTo_ == address(0) || address(verifier_) == address(0)) {
            revert ZeroAddress();
        }
        if (pqKeyHash_ == bytes32(0)) revert WrongPqKey();
        if (withdrawTo_ == address(this)) revert BadAddress();
        owner = owner_;
        pqKeyHash = pqKeyHash_;
        verifier = verifier_;
        factory = msg.sender;
        withdrawTo = withdrawTo_;
        guardian = guardian_;
        LaunchRules.check(launchCap_, launchTokens_);
        launchCap = launchCap_;
        for (uint256 i; i < launchTokens_.length; ++i) {
            _launchTokens.push(launchTokens_[i]);
            _launchScale[launchTokens_[i]] = LaunchRules.scaleOf(launchTokens_[i]);
        }
        emit OwnerSet(owner_);
        emit PqKeySet(pqKeyHash_);
        emit WithdrawToSet(withdrawTo_);
        emit GuardianSet(guardian_);
    }

    // ------------------------------------------------------------------
    // Agent spending
    // ------------------------------------------------------------------

    /// @notice An agent pays an approved wallet directly.
    function pay(address token, address to, uint256 amount) external nonReentrant {
        _checkDirectSpend();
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
        _checkDirectSpend();
        bytes4 selector = _checkCall(token, target, data);

        _useBudget(msg.sender, token, amount);
        spent = _callWithExactApproval(IERC20(token), amount, target, data);
        if (spent < amount) _refundBudget(msg.sender, token, amount - spent);

        emit AgentCalled(msg.sender, target, selector, token, spent, ref);
    }

    /// @dev The checks every agent call goes through: an approved contract and function, never
    /// the token or the vault itself, and the refund check if the owner turned it on.
    function _checkCall(address token, address target, bytes calldata data) internal view returns (bytes4 selector) {
        if (data.length < 4) revert CallNotAllowed(target, bytes4(0));
        selector = bytes4(data[:4]);
        if (!allowedCalls[target][selector]) revert CallNotAllowed(target, selector);
        // Never let an agent call a token or the vault itself, even if allowlisted by mistake.
        if (target == token || target == address(this)) revert CallNotAllowed(target, selector);
        _checkRefundArgument(target, selector, data);
    }

    /// @dev Hook for vault versions that route agent spending another way (see
    /// shared/SharedAgentBudgetVault.sol). This version lets pay and execute run directly.
    function _checkDirectSpend() internal view virtual {}

    /// @dev Hook for vault versions with more settings: whether `s` may be part of the first
    /// budget. This version has none.
    function _isExtraSetupAction(bytes4) internal view virtual returns (bool) {
        return false;
    }

    /// @dev Hook for vault versions with more settings: whether the action takes effect at once.
    /// This version has none, so any other selector is unknown.
    function _takesEffectNowExtra(bytes4 s, bytes calldata) internal view virtual returns (bool) {
        revert UnknownAction(s);
    }

    /// @dev If the owner named a refund argument for this call, it must be a clean address
    /// word equal to this vault or the owner's wallet.
    function _checkRefundArgument(address target, bytes4 selector, bytes calldata data) internal view {
        uint256 argument = refundArgument[target][selector];
        if (argument == 0) return;
        uint256 start = 4 + 32 * (argument - 1);
        if (data.length < start + 32) revert RefundNotToVaultOrOwner(address(0));
        uint256 word = uint256(bytes32(data[start:start + 32]));
        if (word >> 160 != 0) revert RefundNotToVaultOrOwner(address(0));
        address refundTo = address(uint160(word));
        if (refundTo != address(this) && refundTo != owner) revert RefundNotToVaultOrOwner(refundTo);
    }

    /// @notice How much `agent` can still spend of `token` right now.
    function available(address agent, address token) external view returns (uint256) {
        TokenLimit memory l = limits[agent][token];
        uint256 used = _currentUsed(agent, token, l.perDay);
        return used >= l.perDay ? 0 : l.perDay - used;
    }

    /// @notice The stablecoins agents may use while the launch cap applies. Empty when there is no cap.
    function launchTokens() external view returns (address[] memory) {
        return _launchTokens;
    }

    /// @notice What the vault holds in its launch stablecoins, in dollars with 18 decimals.
    function launchHeld() public view returns (uint256 held) {
        address[] memory tokens = _launchTokens;
        for (uint256 i; i < tokens.length; ++i) {
            held += IERC20(tokens[i]).balanceOf(address(this)) * _launchScale[tokens[i]];
        }
    }

    // ------------------------------------------------------------------
    // Owner actions: wallet + post-quantum signature
    // ------------------------------------------------------------------

    /// @notice The 32 bytes the owner signs with ML-DSA-44 (context PQ_CONTEXT) for an
    /// owner action at `nonce_`.
    function actionDigest(bytes calldata action, uint256 nonce_) external view returns (bytes32) {
        return _digest(OP_ACTION, keccak256(action), nonce_);
    }

    /// @notice The 32 bytes to sign to start a wallet recovery at `nonce_`.
    function walletRecoveryDigest(address newOwner, uint256 nonce_) external view returns (bytes32) {
        return _digest(OP_WALLET_RECOVERY, keccak256(abi.encode(newOwner)), nonce_);
    }

    /// @notice The 32 bytes to sign to cancel the pending key recovery at `nonce_`.
    function cancelRecoveryDigest(uint256 nonce_) external view returns (bytes32) {
        Recovery memory r = recovery;
        return _digest(OP_CANCEL_RECOVERY, keccak256(abi.encode(r.kind, r.value, r.eta)), nonce_);
    }

    /// @notice Run an owner action. `action` is the ABI-encoded call to one of the
    /// settings functions below. It must come from the owner's wallet and carry an
    /// ML-DSA-44 signature over actionDigest(action, nonce). Tightening changes and
    /// withdrawals run at once; loosening changes are queued for 48 hours.
    /// @return id The queue id, or zero if the action ran at once.
    function ownerAction(bytes calldata action, bytes calldata pqPublicKey, bytes calldata pqSignature)
        external
        onlyOwner
        nonReentrant
        returns (bytes32 id)
    {
        uint256 used = _checkPq(OP_ACTION, keccak256(action), pqPublicKey, pqSignature);
        if (_takesEffectNow(action)) {
            _run(action);
            return bytes32(0);
        }
        id = keccak256(abi.encode(used, action));
        uint64 eta = uint64(block.timestamp + LOOSEN_DELAY);
        queued[id] = Queued({eta: eta, selector: bytes4(action[:4])});
        emit ActionQueued(id, used, eta, action);
    }

    /// @notice Run a queued action once its 48 hours have passed. Anyone can call this;
    /// the owner already signed the action.
    function executeQueued(uint256 queuedNonce, bytes calldata action) external nonReentrant {
        bytes32 id = keccak256(abi.encode(queuedNonce, action));
        Queued memory q = queued[id];
        if (q.eta == 0) revert NotQueued(id);
        if (block.timestamp < q.eta) revert TooEarly(q.eta);
        if (block.timestamp > q.eta + QUEUE_GRACE) revert Stale(q.eta);
        if (q.selector == this.setAgent.selector || q.selector == this.setTokenLimit.selector) {
            // Both take the agent as their first argument.
            address agent = abi.decode(action[4:36], (address));
            uint64 revoked = revokedAt[agent];
            if (revoked != 0 && revoked >= q.eta - LOOSEN_DELAY) revert AgentRevokedSinceQueued(agent);
        }
        delete queued[id];
        _run(action);
        emit ActionExecuted(id);
    }

    /// @notice Cancel a queued change. The owner's wallet or the guardian can cancel,
    /// except that the guardian cannot cancel a change of guardian.
    function cancelQueued(bytes32 id) external {
        Queued memory q = queued[id];
        if (q.eta == 0) revert NotQueued(id);
        if (msg.sender != owner) {
            if (msg.sender != guardian) revert NotOwnerOrGuardian();
            if (q.selector == this.setGuardian.selector) revert GuardianCannotCancel();
        }
        delete queued[id];
        emit ActionCancelled(id, msg.sender);
    }

    /// @notice The first budget, applied at once by the factory in the transaction that
    /// creates the vault. `actions` are encoded calls to setAgent, setTokenLimit,
    /// setCallAllowed, setRefundArgument, setRecipientAllowed or setPrivateRecipientsRoot,
    /// nothing else.
    /// @dev No post-quantum signature: the creator picks the key in the same call, so a
    /// signature would prove nothing more. The vault holds no money yet, and it can be
    /// called once only, so a stolen wallet or key can never use this on a live vault.
    function initialSetup(bytes[] calldata actions) external nonReentrant {
        if (msg.sender != factory) revert NotFactory();
        if (initialSetupDone) revert SetupClosed();
        initialSetupDone = true;
        for (uint256 i; i < actions.length; ++i) {
            bytes calldata action = actions[i];
            if (action.length < 4) revert NotASetupAction(bytes4(0));
            bytes4 s = bytes4(action[:4]);
            if (
                s != this.setAgent.selector && s != this.setTokenLimit.selector && s != this.setCallAllowed.selector
                    && s != this.setRefundArgument.selector && s != this.setRecipientAllowed.selector
                    && s != this.setPrivateRecipientsRoot.selector && !_isExtraSetupAction(s)
            ) revert NotASetupAction(s);
            _run(action);
        }
        emit InitialSetup(actions.length);
    }

    // ------------------------------------------------------------------
    // Quick safety switches: no post-quantum signature needed
    // ------------------------------------------------------------------

    /// @notice Stop all agent spending. The owner's wallet or the guardian can pause.
    function pause() external {
        if (msg.sender != owner && msg.sender != guardian) revert NotOwnerOrGuardian();
        paused = true;
        emit Paused(msg.sender);
    }

    /// @notice Revoke an agent at once with the owner's wallet alone.
    function revokeAgentNow(address agent) external onlyOwner {
        delete agents[agent];
        revokedAt[agent] = uint64(block.timestamp);
        emit AgentRevoked(agent);
    }

    // ------------------------------------------------------------------
    // Key recovery
    // ------------------------------------------------------------------

    /// @notice Lost the post-quantum key: the wallet starts replacing it. Takes 14 days,
    /// and either key or the guardian can cancel.
    function startPqKeyRecovery(bytes32 newPqKeyHash) external onlyOwner {
        if (newPqKeyHash == bytes32(0)) revert WrongPqKey();
        _startRecovery(RecoveryKind.PqKey, newPqKeyHash);
    }

    /// @notice Lost the wallet: the post-quantum key starts replacing it. Anyone can send
    /// this. Takes 14 days, and either key or the guardian can cancel.
    function startWalletRecovery(address newOwner, bytes calldata pqPublicKey, bytes calldata pqSignature)
        external
        nonReentrant
    {
        if (newOwner == address(0)) revert ZeroAddress();
        if (newOwner == address(this)) revert BadAddress();
        _checkPq(OP_WALLET_RECOVERY, keccak256(abi.encode(newOwner)), pqPublicKey, pqSignature);
        _startRecovery(RecoveryKind.Wallet, bytes32(uint256(uint160(newOwner))));
    }

    /// @notice The owner's wallet or the guardian cancels a pending recovery. Cancelling
    /// only keeps things as they are, so either key alone may do it.
    function cancelRecovery() external {
        if (recovery.kind == RecoveryKind.None) revert NoRecovery();
        if (msg.sender != owner && msg.sender != guardian) revert NotOwnerOrGuardian();
        delete recovery;
        emit RecoveryCancelled(msg.sender);
    }

    /// @notice The post-quantum key cancels a pending recovery. Anyone can send this.
    function cancelRecoveryWithPq(bytes calldata pqPublicKey, bytes calldata pqSignature) external nonReentrant {
        Recovery memory r = recovery;
        if (r.kind == RecoveryKind.None) revert NoRecovery();
        _checkPq(OP_CANCEL_RECOVERY, keccak256(abi.encode(r.kind, r.value, r.eta)), pqPublicKey, pqSignature);
        delete recovery;
        emit RecoveryCancelled(msg.sender);
    }

    /// @notice Finish a recovery once 14 days have passed. Anyone can call this.
    function finishRecovery() external {
        Recovery memory r = recovery;
        if (r.kind == RecoveryKind.None) revert NoRecovery();
        if (block.timestamp < r.eta) revert TooEarly(r.eta);
        delete recovery;
        if (r.kind == RecoveryKind.PqKey) {
            pqKeyHash = r.value;
            emit PqKeySet(r.value);
        } else {
            owner = address(uint160(uint256(r.value)));
            emit OwnerSet(owner);
        }
        emit RecoveryFinished(r.kind, r.value);
    }

    // ------------------------------------------------------------------
    // Settings: reachable only through ownerAction / executeQueued
    // ------------------------------------------------------------------

    function withdraw(address token, uint256 amount) external onlySelf {
        IERC20(token).safeTransfer(withdrawTo, amount);
        emit Withdrawn(token, withdrawTo, amount);
    }

    function unpause() external onlySelf {
        paused = false;
        emit Unpaused();
    }

    function setAgent(address agent, uint64 expiry) external onlySelf {
        if (agent == address(0)) revert ZeroAddress();
        if (agent == owner || agent == address(this)) revert BadAddress();
        if (expiry <= block.timestamp) revert BadExpiry();
        agents[agent] = Agent({active: true, expiry: expiry});
        emit AgentSet(agent, expiry);
    }

    function revokeAgent(address agent) external onlySelf {
        delete agents[agent];
        revokedAt[agent] = uint64(block.timestamp);
        emit AgentRevoked(agent);
    }

    /// @notice perDay of zero removes the token.
    function setTokenLimit(address agent, address token, uint128 perPayment, uint128 perDay) external onlySelf {
        if (token == address(0)) revert ZeroAddress();
        if (perPayment > perDay) revert BadLimits();
        if (perDay != 0 && launchCap != 0 && _launchScale[token] == 0) revert NotALaunchToken(token);
        limits[agent][token] = TokenLimit({perPayment: perPayment, perDay: perDay});
        emit TokenLimitSet(agent, token, perPayment, perDay);
    }

    function setCallAllowed(address target, bytes4 selector, bool allowed) external onlySelf {
        if (allowed) {
            if (target == address(this)) revert BadAddress();
            if (target.code.length == 0) revert NotAContract(target);
        }
        allowedCalls[target][selector] = allowed;
        emit CallAllowed(target, selector, allowed);
    }

    /// @notice Name the argument (from 1) of an approved call that says who gets a refund;
    /// zero removes the check. Turning the check on takes effect at once; removing or moving
    /// it waits 48 hours.
    function setRefundArgument(address target, bytes4 selector, uint8 argument) external onlySelf {
        refundArgument[target][selector] = argument;
        emit RefundArgumentSet(target, selector, argument);
    }

    function setRecipientAllowed(address recipient, bool allowed) external onlySelf {
        if (recipient == address(0)) revert ZeroAddress();
        if (recipient == address(this)) revert BadAddress();
        allowedRecipients[recipient] = allowed;
        emit RecipientAllowed(recipient, allowed);
    }

    function setPrivateRecipientsRoot(bytes32 root) external onlySelf {
        privateRecipientsRoot = root;
        emit PrivateRecipientsRootSet(root);
    }

    function setGuardian(address guardian_) external onlySelf {
        guardian = guardian_;
        emit GuardianSet(guardian_);
    }

    function setWithdrawTo(address withdrawTo_) external onlySelf {
        if (withdrawTo_ == address(0)) revert ZeroAddress();
        if (withdrawTo_ == address(this)) revert BadAddress();
        withdrawTo = withdrawTo_;
        emit WithdrawToSet(withdrawTo_);
    }

    function setOwner(address owner_) external onlySelf {
        if (owner_ == address(0)) revert ZeroAddress();
        if (owner_ == address(this)) revert BadAddress();
        owner = owner_;
        emit OwnerSet(owner_);
    }

    function setPqKey(bytes32 pqKeyHash_) external onlySelf {
        if (pqKeyHash_ == bytes32(0)) revert WrongPqKey();
        pqKeyHash = pqKeyHash_;
        emit PqKeySet(pqKeyHash_);
    }

    // ------------------------------------------------------------------
    // Internal
    // ------------------------------------------------------------------

    function _digest(bytes32 op, bytes32 payloadHash, uint256 nonce_) internal view returns (bytes32) {
        return keccak256(abi.encode(op, block.chainid, address(this), nonce_, payloadHash));
    }

    /// @dev Checks the key matches and the signature is valid for the current nonce,
    /// then uses up that nonce. Returns the nonce used.
    function _checkPq(bytes32 op, bytes32 payloadHash, bytes calldata pqPublicKey, bytes calldata pqSignature)
        internal
        returns (uint256 used)
    {
        if (keccak256(pqPublicKey) != pqKeyHash) revert WrongPqKey();
        used = nonce;
        bytes32 digest = _digest(op, payloadHash, used);
        if (!verifier.verifyWithContext(pqPublicKey, abi.encodePacked(digest), PQ_CONTEXT, pqSignature)) {
            revert BadPqSignature();
        }
        nonce = used + 1;
    }

    /// @dev True for withdrawals, unpausing and changes that only tighten limits.
    function _takesEffectNow(bytes calldata action) internal view returns (bool) {
        if (action.length < 4) revert UnknownAction(bytes4(0));
        bytes4 s = bytes4(action[:4]);
        bytes calldata args = action[4:];
        if (s == this.withdraw.selector || s == this.unpause.selector || s == this.revokeAgent.selector) {
            return true;
        }
        if (s == this.setTokenLimit.selector) {
            (address agent, address token, uint128 perPayment, uint128 perDay) =
                abi.decode(args, (address, address, uint128, uint128));
            TokenLimit memory cur = limits[agent][token];
            return perPayment <= cur.perPayment && perDay <= cur.perDay;
        }
        if (s == this.setCallAllowed.selector) {
            (,, bool allowed) = abi.decode(args, (address, bytes4, bool));
            return !allowed;
        }
        if (s == this.setRefundArgument.selector) {
            (address target, bytes4 selector, uint8 argument) = abi.decode(args, (address, bytes4, uint8));
            return argument != 0 && refundArgument[target][selector] == 0;
        }
        if (s == this.setRecipientAllowed.selector) {
            (, bool allowed) = abi.decode(args, (address, bool));
            return !allowed;
        }
        if (s == this.setAgent.selector) {
            (address agent, uint64 expiry) = abi.decode(args, (address, uint64));
            Agent memory cur = agents[agent];
            return cur.active && expiry <= cur.expiry;
        }
        if (
            s == this.setPrivateRecipientsRoot.selector || s == this.setGuardian.selector
                || s == this.setWithdrawTo.selector || s == this.setOwner.selector || s == this.setPqKey.selector
        ) {
            return false;
        }
        return _takesEffectNowExtra(s, args);
    }

    function _run(bytes calldata action) internal {
        (bool ok, bytes memory ret) = address(this).call(action);
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 32), mload(ret))
            }
        }
    }

    function _startRecovery(RecoveryKind kind, bytes32 value) internal {
        if (recovery.kind != RecoveryKind.None) revert RecoveryPending();
        uint64 eta = uint64(block.timestamp + RECOVERY_DELAY);
        recovery = Recovery({kind: kind, eta: eta, value: value});
        emit RecoveryStarted(kind, value, eta);
    }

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
        if (launchCap != 0) {
            uint256 held = launchHeld();
            if (held > launchCap) revert OverLaunchCap(held, launchCap);
        }

        _usage[agent][token] = Usage({updatedAt: uint64(block.timestamp), used: uint192(used + amount)});
    }

    /// @dev Approves exactly `amount`, makes the call, resets the approval to zero and
    /// returns the larger of what the target pulled through the approval and what the vault
    /// lost overall, so tokens sent back during the call can't be used to win back budget.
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
        uint256 left = token.allowance(address(this), target);
        uint256 pulled = left >= amount ? 0 : amount - left;
        token.forceApprove(target, 0);
        uint256 balanceAfter = token.balanceOf(address(this));
        uint256 lost = balanceBefore > balanceAfter ? balanceBefore - balanceAfter : 0;
        if (lost > amount) revert SpentTooMuch(lost, amount);
        spent = pulled > lost ? pulled : lost;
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
