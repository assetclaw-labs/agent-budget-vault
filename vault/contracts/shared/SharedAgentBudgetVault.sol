// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {AgentBudgetVault} from "../AgentBudgetVault.sol";
import {IPqVerifier} from "../IPqVerifier.sol";
import {LaunchRules} from "../LaunchRules.sol";
import {ISharedBudgetFactory, ISharedBudgetHub, ISharedBudgetVault} from "./ISharedBudget.sol";

/// @title SharedAgentBudgetVault
/// @notice An AgentBudgetVault that can share one daily dollar budget with its owner's vaults on
/// other chains (factory VERSION 5).
///
/// Everything in AgentBudgetVault still applies. On top of it, the owner can link the vault
/// with setSharedBudget(capUsd). While it is linked, agents can't pay or call directly: they ask
/// with requestSharedPay or requestSharedExecute. The vault checks its own limits first and
/// holds that amount of the agent's budget, then asks the SharedBudgetLedger on Reactive Network
/// through this chain's hub. The ledger adds the request to the owner's total for the day
/// across every linked vault, and answers. On a yes the vault makes the payment or call in the
/// same transaction as the answer, after checking its own rules again. On a no, or if the
/// payment can't be made any more, the agent's budget comes back.
///
/// So the vault's own caps stay the hard limit and the ledger can only refuse more. If the
/// ledger never answers, a request can be given up after SHARED_TIMEOUT by anyone, and its
/// budget comes back. A vault that isn't linked works exactly like AgentBudgetVault.
///
/// Linking, and lowering the shared cap, take effect at once. Raising it or unlinking loosens
/// limits, so it waits 48 hours like any other loosening change.
/// @dev Unaudited. Do not deposit real funds.
contract SharedAgentBudgetVault is AgentBudgetVault, ISharedBudgetVault {
    using SafeERC20 for IERC20;

    enum SpendKind {
        None,
        Pay,
        Execute
    }

    /// @notice A request waiting for the ledger's answer. For a payment, `target` is the wallet paid.
    struct SharedSpend {
        SpendKind kind;
        address agent;
        uint64 createdAt;
        address token;
        uint256 amount;
        address target;
        bytes32 ref;
        bytes data;
        /// The agent's daily cap for the token when the request was made.
        uint128 perDayAtRequest;
    }

    /// @notice After this long without an answer, anyone can give a request up and return its budget.
    uint256 public constant SHARED_TIMEOUT = 1 hours;

    /// @notice This chain's hub, which passes requests to the ledger and brings its answers back.
    ISharedBudgetHub public immutable sharedHub;
    address[] internal _sharedTokens;
    /// @dev 10**(18 - decimals) for each dollar stablecoin the shared budget counts; zero otherwise.
    mapping(address token => uint256 scale) internal _sharedScale;

    /// @notice The vault's shared daily cap in dollars with 18 decimals. Zero means not linked.
    uint256 public sharedCapUsd;
    /// @notice The group the vault is linked in: its owner wallet when it last linked.
    address public sharedGroup;
    /// @notice Counts link changes, so the ledger can tell the newest one.
    uint64 public sharedLinkNonce;
    /// @notice Number of shared requests made. Request ids start at 1.
    uint256 public sharedRequestCount;
    mapping(uint256 id => SharedSpend) internal _sharedSpends;

    event SharedBudgetSet(address indexed group, uint256 capUsd, uint64 linkNonce);
    event SharedSpendRequested(
        uint256 indexed id, address indexed agent, address indexed token, uint256 amount, address target, bytes32 ref
    );
    event SharedSpendDone(uint256 indexed id, uint256 spent);
    event SharedSpendRefused(uint256 indexed id);
    event SharedSpendFailed(uint256 indexed id, bytes reason);
    event SharedSpendExpired(uint256 indexed id);
    event SharedDecisionIgnored(uint256 indexed id, bool approved);

    error SharedBudgetOn();
    error SharedBudgetOff();
    error NotSharedToken(address token);
    error NotHub();
    error NotPending(uint256 id);
    error NotExpired(uint256 at);

    /// @dev Made by SharedBudgetVaultFactory, which gives every vault its hub and the dollar
    /// stablecoins the shared budget counts.
    constructor(
        address owner_,
        bytes32 pqKeyHash_,
        IPqVerifier verifier_,
        address withdrawTo_,
        address guardian_,
        uint256 launchCap_,
        address[] memory launchTokens_
    ) AgentBudgetVault(owner_, pqKeyHash_, verifier_, withdrawTo_, guardian_, launchCap_, launchTokens_) {
        ISharedBudgetFactory f = ISharedBudgetFactory(msg.sender);
        sharedHub = ISharedBudgetHub(f.sharedHub());
        address[] memory tokens = f.sharedTokens();
        for (uint256 i; i < tokens.length; ++i) {
            _sharedTokens.push(tokens[i]);
            _sharedScale[tokens[i]] = LaunchRules.scaleOf(tokens[i]);
        }
    }

    // ------------------------------------------------------------------
    // Agent requests while linked
    // ------------------------------------------------------------------

    /// @notice While linked, an agent asks to pay an approved wallet. The payment is made when
    /// the ledger answers yes.
    function requestSharedPay(address token, address to, uint256 amount) external nonReentrant returns (uint256 id) {
        uint256 scale = _sharedChecks(token);
        if (!allowedRecipients[to]) revert RecipientNotAllowed(to);
        _useBudget(msg.sender, token, amount);
        id = _store(SpendKind.Pay, token, amount, to, bytes32(0), "");
        sharedHub.request(sharedGroup, id, amount * scale, sharedCapUsd, sharedLinkNonce);
    }

    /// @notice While linked, an agent asks to call an approved contract, as with execute. The
    /// call is made, with the same exact approval, when the ledger answers yes. `data` is sent
    /// unchanged, so a build from AssetClaw keeps its fee and referral settings.
    function requestSharedExecute(address token, uint256 amount, address target, bytes calldata data, bytes32 ref)
        external
        nonReentrant
        returns (uint256 id)
    {
        uint256 scale = _sharedChecks(token);
        _checkCall(token, target, data);
        _useBudget(msg.sender, token, amount);
        id = _store(SpendKind.Execute, token, amount, target, ref, data);
        sharedHub.request(sharedGroup, id, amount * scale, sharedCapUsd, sharedLinkNonce);
    }

    /// @notice The ledger's answer, from the hub. On a yes the vault checks its own rules again
    /// and makes the payment or call; if that can't happen, the request is given back to the ledger.
    function sharedDecision(uint256 id, bool approved) external nonReentrant {
        if (msg.sender != address(sharedHub)) revert NotHub();
        SharedSpend memory s = _sharedSpends[id];
        if (s.kind == SpendKind.None) {
            // Expired or answered already. If it expired, the ledger was told when it did.
            emit SharedDecisionIgnored(id, approved);
            return;
        }
        delete _sharedSpends[id];

        if (!approved) {
            _refundHeld(s, s.amount);
            emit SharedSpendRefused(id);
            return;
        }
        if (block.timestamp > uint256(s.createdAt) + SHARED_TIMEOUT) {
            // A yes this late may have been counted on an earlier day, while the agent's own cap
            // has refilled since. Spending it could let days of held-up answers land at once,
            // so it is given back instead, the same as a request given up after the timeout.
            _refundHeld(s, s.amount);
            sharedHub.release(id);
            emit SharedSpendExpired(id);
            return;
        }
        try this.runSharedSpend(s) returns (uint256 spent) {
            if (spent < s.amount) {
                _refundHeld(s, s.amount - spent);
                sharedHub.settle(id, spent * _sharedScale[s.token]);
            }
            emit SharedSpendDone(id, spent);
        } catch (bytes memory reason) {
            _refundHeld(s, s.amount);
            sharedHub.release(id);
            emit SharedSpendFailed(id, reason);
        }
    }

    /// @notice Gives up a request the ledger hasn't answered within SHARED_TIMEOUT. Anyone can
    /// call this. The agent's budget comes back and the ledger is told.
    function expireSharedSpend(uint256 id) external nonReentrant {
        SharedSpend memory s = _sharedSpends[id];
        if (s.kind == SpendKind.None) revert NotPending(id);
        uint256 at = uint256(s.createdAt) + SHARED_TIMEOUT;
        if (block.timestamp < at) revert NotExpired(at);
        delete _sharedSpends[id];
        _refundHeld(s, s.amount);
        sharedHub.release(id);
        emit SharedSpendExpired(id);
    }

    /// @notice Makes an approved request, checking the vault's rules as they are now.
    /// @dev Only the vault calls this, from sharedDecision, so that a failure can be caught and
    /// the request given back without the answer itself failing.
    function runSharedSpend(SharedSpend calldata s) external onlySelf returns (uint256 spent) {
        if (paused) revert VaultPaused();
        Agent memory a = agents[s.agent];
        if (!a.active) revert NotAnAgent(s.agent);
        if (block.timestamp >= a.expiry) revert AgentExpired(s.agent);
        if (limits[s.agent][s.token].perDay == 0) revert TokenNotAllowed(s.token);
        if (launchCap != 0) {
            uint256 held = launchHeld();
            if (held > launchCap) revert OverLaunchCap(held, launchCap);
        }
        if (s.kind == SpendKind.Pay) {
            if (!allowedRecipients[s.target]) revert RecipientNotAllowed(s.target);
            IERC20(s.token).safeTransfer(s.target, s.amount);
            emit AgentPaid(s.agent, s.token, s.target, s.amount);
            return s.amount;
        }
        bytes4 selector = _checkCall(s.token, s.target, s.data);
        spent = _callWithExactApproval(IERC20(s.token), s.amount, s.target, s.data);
        emit AgentCalled(s.agent, s.target, selector, s.token, spent, s.ref);
    }

    // ------------------------------------------------------------------
    // Reading
    // ------------------------------------------------------------------

    /// @notice The dollar stablecoins the shared budget counts, one dollar per whole token.
    function sharedTokens() external view returns (address[] memory) {
        return _sharedTokens;
    }

    /// @notice A request still waiting for the ledger's answer (kind None if there is none).
    function sharedSpend(uint256 id) external view returns (SharedSpend memory) {
        return _sharedSpends[id];
    }

    // ------------------------------------------------------------------
    // Owner setting: reachable only through ownerAction, executeQueued or the first budget
    // ------------------------------------------------------------------

    /// @notice Link the vault into its owner's shared budget with a daily cap in dollars with 18
    /// decimals (500e18 is $500), change that cap, or unlink with zero. Linking also moves the
    /// vault into the current owner wallet's group.
    function setSharedBudget(uint256 capUsd) external onlySelf {
        address group = capUsd != 0 || sharedGroup == address(0) ? owner : sharedGroup;
        sharedGroup = group;
        sharedCapUsd = capUsd;
        uint64 n = ++sharedLinkNonce;
        sharedHub.link(group, capUsd, n);
        emit SharedBudgetSet(group, capUsd, n);
    }

    // ------------------------------------------------------------------
    // Hooks into AgentBudgetVault
    // ------------------------------------------------------------------

    /// @dev While linked, every agent spend goes through the ledger.
    function _checkDirectSpend() internal view override {
        if (sharedCapUsd != 0) revert SharedBudgetOn();
    }

    function _isExtraSetupAction(bytes4 s) internal pure override returns (bool) {
        return s == SharedAgentBudgetVault.setSharedBudget.selector;
    }

    /// @dev Linking and lowering the cap tighten limits; raising it and unlinking loosen them.
    function _takesEffectNowExtra(bytes4 s, bytes calldata args) internal view override returns (bool) {
        if (s == this.setSharedBudget.selector) {
            uint256 capUsd = abi.decode(args, (uint256));
            return capUsd != 0 && (sharedCapUsd == 0 || capUsd <= sharedCapUsd);
        }
        revert UnknownAction(s);
    }

    // ------------------------------------------------------------------
    // Internal
    // ------------------------------------------------------------------

    /// @dev Gives back budget a request held, less what the agent's cap has refilled since the
    /// request was made. The daily cap refills continuously, so a hold that waited a day has
    /// already come back through the refill; giving it back in full as well would let stale
    /// requests be turned into fresh budget, past the daily cap.
    /// The refill is worked out at the higher of the cap when the request was made and the cap
    /// now: the hold was taken at the old cap, so lowering the cap afterwards must not turn the
    /// same wait into a bigger refund.
    function _refundHeld(SharedSpend memory s, uint256 amount) internal {
        uint256 perDay = limits[s.agent][s.token].perDay;
        if (s.perDayAtRequest > perDay) perDay = s.perDayAtRequest;
        uint256 refilled = (block.timestamp - uint256(s.createdAt)) * perDay / 1 days;
        if (amount > refilled) _refundBudget(s.agent, s.token, amount - refilled);
    }

    function _sharedChecks(address token) internal view returns (uint256 scale) {
        if (sharedCapUsd == 0) revert SharedBudgetOff();
        scale = _sharedScale[token];
        if (scale == 0) revert NotSharedToken(token);
    }

    function _store(SpendKind kind, address token, uint256 amount, address target, bytes32 ref, bytes memory data)
        internal
        returns (uint256 id)
    {
        id = ++sharedRequestCount;
        _sharedSpends[id] = SharedSpend({
            kind: kind,
            agent: msg.sender,
            createdAt: uint64(block.timestamp),
            token: token,
            amount: amount,
            target: target,
            ref: ref,
            data: data,
            perDayAtRequest: limits[msg.sender][token].perDay
        });
        emit SharedSpendRequested(id, msg.sender, token, amount, target, ref);
    }
}
