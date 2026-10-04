// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IArcadeRegistry} from "./IArcadeRegistry.sol";
import {IGraduationTarget} from "./IGraduationTarget.sol";

/**
 * @title BondingCurve
 * @notice One curve per game token. Constant product with virtual reserves:
 *         always a bid, always an ask, nobody providing liquidity.
 *
 * THE MATHS
 *   k = Va * Vt, held constant.
 *   tokenReserve = Vt - sold
 *   arcuReserve  = Va + reserve          (Va is VIRTUAL — it is not money)
 *   buy  dA:  tokensOut = tokenReserve - ceil(k / (arcuReserve + dA))
 *   sell dT:  arcuOut   = arcuReserve  - ceil(k / (tokenReserve + dT))
 *
 * Both outputs round DOWN because the reserve-after rounds UP. That direction
 * is not a detail. Reverse it and a loop of dust-sized trades drains the curve,
 * which is the most common way contracts of this shape are emptied.
 *
 * Va IS NOT REAL MONEY. It sets the opening price and stops the curve dividing
 * by zero, and it is the reason the AMM would open BELOW the curve's last price
 * unless the LP allocation is chosen to cancel it. Picking `lpSupply` so that
 * `G/L` equals the curve's final price is what makes graduation seamless, and
 * it falls out as `Vt - curveSupply = lpSupply * curveSupply / (curveSupply -
 * lpSupply)`. The constructor checks it rather than trusting the deployer.
 *
 * WHAT GRADUATION IS GATED ON
 * `Verification.Verified` in ArcadeRegistry, checked at the moment of
 * graduation. That hands Arcade Union a lever over other people's money, so the
 * criteria behind that flag are meant to be measured and published in advance —
 * see arcade-network/docs/BONDING_CURVE.md. The contract cannot enforce that
 * the humans behave; it can only make the state they are acting on explicit.
 *
 * FLAGGED BLOCKS BUYING AND NEVER BLOCKS SELLING. If a game turns out to be
 * fraud the job is to stop new money going in while leaving the exit open for
 * everyone already inside. A contract that can trap holders is worse than one
 * that cannot flag at all.
 *
 * AN UNGRADUATED CURVE IS NOT TRAPPED MONEY. This contract is itself a market
 * maker holding real reserves, so there is always a bid. A curve that never
 * gets verified is a market that never got deeper liquidity, not a locked box —
 * which is why there is no refund path here, and why adding one would be new
 * attack surface guarding a problem that does not exist.
 */
contract BondingCurve is ReentrancyGuard {
    using SafeERC20 for IERC20;

    // --- immutable configuration ---------------------------------------------

    IERC20 public immutable token;
    IArcadeRegistry public immutable registry;
    IGraduationTarget public immutable graduationTarget;
    uint256 public immutable gameId;

    /// @notice Virtual reserves. `virtualArcu` is not money; see the notes.
    uint256 public immutable virtualArcu;
    uint256 public immutable virtualTokens;
    /// @notice k = virtualArcu * virtualTokens, fixed for the life of the curve.
    uint256 public immutable k;

    /// @notice Tokens buyable through the curve.
    uint256 public immutable curveSupply;
    /// @notice Tokens handed to the AMM at graduation.
    uint256 public immutable lpSupply;
    /// @notice Real ARCU the curve will hold once `curveSupply` is gone.
    uint256 public immutable raiseTarget;

    uint16 public immutable feeBps;
    address public immutable feeRecipient;

    uint16 public constant MAX_FEE_BPS = 500; // 5%, a ceiling rather than a target

    // --- state ---------------------------------------------------------------

    /// @notice Tokens dispensed so far.
    uint256 public sold;
    /**
     * @notice Real ARCU backing the curve.
     * @dev Tracked explicitly and never read from `address(this).balance`.
     *      Balance can be increased by a forced send that this contract never
     *      agreed to, and accounting that trusts it can be nudged off the
     *      invariant by anyone willing to burn a little ARCU.
     */
    uint256 public reserve;
    /// @notice Fees owed to `feeRecipient`. Never part of `reserve`.
    uint256 public accruedFees;
    bool public graduated;

    // --- events --------------------------------------------------------------

    event Bought(address indexed buyer, uint256 arcuIn, uint256 fee, uint256 tokensOut, uint256 newPriceQ);
    event Sold(address indexed seller, uint256 tokensIn, uint256 arcuOut, uint256 fee, uint256 newPriceQ);
    event Graduated(address indexed target, uint256 arcuMoved, uint256 tokensMoved);
    event FeesClaimed(address indexed to, uint256 amount);

    // --- errors --------------------------------------------------------------

    error ZeroAddress();
    error BadParameters();
    error CurveParametersDoNotGraduateCleanly();
    error AlreadyGraduated();
    error NothingToBuy();
    error CurveExhausted();
    error GameNotVerified(IArcadeRegistry.Verification actual);
    error GameFlagged();
    error CurveNotFinished(uint256 soldNow, uint256 needed);
    error SlippageTooHigh(uint256 got, uint256 wanted);
    error NotFeeRecipient();
    error TransferFailed();

    /**
     * @param token_        the game token; its ENTIRE supply must be sent here
     * @param curveSupply_  tokens buyable through the curve
     * @param lpSupply_     tokens for the AMM at graduation
     * @param virtualArcu_  sets the opening price and the raise target
     */
    constructor(
        IERC20 token_,
        IArcadeRegistry registry_,
        IGraduationTarget graduationTarget_,
        uint256 gameId_,
        uint256 curveSupply_,
        uint256 lpSupply_,
        uint256 virtualArcu_,
        uint16 feeBps_,
        address feeRecipient_
    ) {
        if (address(token_) == address(0) || address(registry_) == address(0)) revert ZeroAddress();
        if (address(graduationTarget_) == address(0) || feeRecipient_ == address(0)) revert ZeroAddress();
        if (curveSupply_ == 0 || lpSupply_ == 0 || virtualArcu_ == 0) revert BadParameters();
        if (lpSupply_ >= curveSupply_) revert BadParameters();
        if (feeBps_ > MAX_FEE_BPS) revert BadParameters();
        if (gameId_ == 0) revert BadParameters();

        // Vt - S = L*S/(S-L). Derived rather than supplied, so a deployer cannot
        // ship a curve that gaps down the instant it graduates.
        uint256 u = (lpSupply_ * curveSupply_) / (curveSupply_ - lpSupply_);
        if (u == 0) revert BadParameters();
        uint256 vt = curveSupply_ + u;

        // Integer division above loses a remainder. Reject anything that does
        // not land exactly, rather than silently shipping a curve that gaps by
        // a few wei of price -- the whole point of this constraint is exactness.
        if ((lpSupply_ * curveSupply_) % (curveSupply_ - lpSupply_) != 0) {
            revert CurveParametersDoNotGraduateCleanly();
        }

        token = token_;
        registry = registry_;
        graduationTarget = graduationTarget_;
        gameId = gameId_;
        curveSupply = curveSupply_;
        lpSupply = lpSupply_;
        virtualArcu = virtualArcu_;
        virtualTokens = vt;
        k = virtualArcu_ * vt;
        raiseTarget = (virtualArcu_ * curveSupply_) / u;
        feeBps = feeBps_;
        feeRecipient = feeRecipient_;
    }

    // --- views ---------------------------------------------------------------

    /// @notice Current spot price, scaled by 1e18 (ARCU per whole token).
    function priceQ() public view returns (uint256) {
        uint256 tokenReserve = virtualTokens - sold;
        return ((virtualArcu + reserve) * 1e18) / tokenReserve;
    }

    /// @notice How far along the curve is, in basis points of `curveSupply`.
    function progressBps() external view returns (uint256) {
        return (sold * 10_000) / curveSupply;
    }

    /// @notice Tokens you would receive for `arcuIn`, after fee.
    function quoteBuy(uint256 arcuIn) public view returns (uint256 tokensOut, uint256 fee) {
        fee = (arcuIn * feeBps) / 10_000;
        uint256 net = arcuIn - fee;
        uint256 tokenReserve = virtualTokens - sold;
        uint256 arcuReserve = virtualArcu + reserve;
        // ceil on the reserve-after => tokensOut rounds DOWN, in the curve's favour
        uint256 after_ = _ceilDiv(k, arcuReserve + net);
        tokensOut = tokenReserve > after_ ? tokenReserve - after_ : 0;
        uint256 remaining = curveSupply - sold;
        if (tokensOut > remaining) tokensOut = remaining;
    }

    /// @notice ARCU you would receive for selling `tokensIn`, after fee.
    function quoteSell(uint256 tokensIn) public view returns (uint256 arcuOut, uint256 fee) {
        uint256 tokenReserve = virtualTokens - sold;
        uint256 arcuReserve = virtualArcu + reserve;
        uint256 after_ = _ceilDiv(k, tokenReserve + tokensIn);
        uint256 gross = arcuReserve > after_ ? arcuReserve - after_ : 0;
        if (gross > reserve) gross = reserve; // never pay out virtual ARCU
        fee = (gross * feeBps) / 10_000;
        arcuOut = gross - fee;
    }

    /// @notice Whether `graduate()` would succeed right now, and why not if it would not.
    function canGraduate() external view returns (bool ok, string memory reason) {
        if (graduated) return (false, "already graduated");
        if (sold < curveSupply) return (false, "curve not finished");
        IArcadeRegistry.Verification v = registry.game(gameId).verification;
        if (v == IArcadeRegistry.Verification.Flagged) return (false, "game flagged");
        if (v != IArcadeRegistry.Verification.Verified) return (false, "game not verified");
        return (true, "");
    }

    // --- trading -------------------------------------------------------------

    function buy(uint256 minTokensOut) external payable nonReentrant returns (uint256 tokensOut) {
        if (graduated) revert AlreadyGraduated();
        if (msg.value == 0) revert NothingToBuy();
        if (sold >= curveSupply) revert CurveExhausted();

        // Flagged stops money going IN. It never stops it coming out.
        if (registry.game(gameId).verification == IArcadeRegistry.Verification.Flagged) {
            revert GameFlagged();
        }

        uint256 fee;
        (tokensOut, fee) = quoteBuy(msg.value);
        if (tokensOut == 0) revert NothingToBuy();
        if (tokensOut < minTokensOut) revert SlippageTooHigh(tokensOut, minTokensOut);

        sold += tokensOut;
        reserve += msg.value - fee;
        accruedFees += fee;

        token.safeTransfer(msg.sender, tokensOut);
        emit Bought(msg.sender, msg.value, fee, tokensOut, priceQ());
    }

    function sell(uint256 tokensIn, uint256 minArcuOut) external nonReentrant returns (uint256 arcuOut) {
        if (graduated) revert AlreadyGraduated();
        if (tokensIn == 0 || tokensIn > sold) revert BadParameters();

        uint256 fee;
        (arcuOut, fee) = quoteSell(tokensIn);
        if (arcuOut < minArcuOut) revert SlippageTooHigh(arcuOut, minArcuOut);

        sold -= tokensIn;
        reserve -= (arcuOut + fee);
        accruedFees += fee;

        // Tokens in first, ARCU out last. nonReentrant covers the call below,
        // but the ordering should be right on its own merits too.
        token.safeTransferFrom(msg.sender, address(this), tokensIn);
        _send(msg.sender, arcuOut);
        emit Sold(msg.sender, tokensIn, arcuOut, fee, priceQ());
    }

    // --- graduation ----------------------------------------------------------

    /**
     * @notice Close the curve and move its liquidity to the AMM.
     * @dev Permissionless on purpose: anyone may trigger it once the conditions
     *      hold. Making this owner-only would mean the operator could sit on a
     *      finished, verified curve indefinitely, which is a lever nobody needs.
     */
    function graduate() external nonReentrant {
        if (graduated) revert AlreadyGraduated();
        if (sold < curveSupply) revert CurveNotFinished(sold, curveSupply);

        IArcadeRegistry.Verification v = registry.game(gameId).verification;
        if (v == IArcadeRegistry.Verification.Flagged) revert GameFlagged();
        if (v != IArcadeRegistry.Verification.Verified) revert GameNotVerified(v);

        graduated = true;                 // set before any external call
        uint256 arcuOut = reserve;
        reserve = 0;
        uint256 tokensOut = lpSupply;

        token.safeTransfer(address(graduationTarget), tokensOut);
        graduationTarget.onGraduate{value: arcuOut}(address(token), tokensOut, gameId);

        emit Graduated(address(graduationTarget), arcuOut, tokensOut);
    }

    // --- fees ----------------------------------------------------------------

    function claimFees() external nonReentrant returns (uint256 amount) {
        if (msg.sender != feeRecipient) revert NotFeeRecipient();
        amount = accruedFees;
        accruedFees = 0;
        _send(feeRecipient, amount);
        emit FeesClaimed(feeRecipient, amount);
    }

    // --- internals -----------------------------------------------------------

    function _ceilDiv(uint256 a, uint256 b) private pure returns (uint256) {
        return a == 0 ? 0 : (a - 1) / b + 1;
    }

    function _send(address to, uint256 amount) private {
        if (amount == 0) return;
        (bool ok, ) = payable(to).call{value: amount}("");
        if (!ok) revert TransferFailed();
    }

    /// @dev No receive(). ARCU arrives through `buy()` or not at all, so a plain
    ///      transfer cannot quietly land outside the accounting.
}
