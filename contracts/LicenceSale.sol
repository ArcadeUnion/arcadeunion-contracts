// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ArcadeUnionToken} from "./ArcadeUnionToken.sol";
import {FounderNodeLicence} from "./FounderNodeLicence.sol";

/**
 * @title LicenceSale
 * @notice Sells Founder Node licences on a published, stepped price ladder.
 *
 * PRICE LADDER (tranches of 100, price is a pure function of how many have sold):
 *   licences     1 - 1,000   $50  rising $10  per 100  ->  ends $140
 *   licences 1,001 - 5,000        rising $50  per 100  ->  $190 to $2,140
 *   licences 5,001 +              rising $100 per 100  ->  $2,240 upward
 *
 * PAYMENT:
 *   licences 1 - 2,000    100% USDC
 *   licences 2,001 +       50% USDC + 50% $ARCU, and the $ARCU is BURNED
 *
 * The burn is the token's largest sink, and it lets operators compound rewards
 * from nodes they already run into more nodes. Keeping half the price in USDC is
 * deliberate: USDC is the only thing that can fund liquidity and working costs,
 * and a sale priced entirely in its own token funds neither.
 *
 * OPERATING DRAW:
 *   min($5,000, 20% of that period's USDC revenue), per 30-day period.
 *   Enforced here rather than promised elsewhere. A flat "$5,000 a month" cap
 *   would take the entire revenue of an early month and leave nothing for
 *   liquidity; tying it to a share of sales cannot do that.
 */
contract LicenceSale is AccessControl, ReentrancyGuard, Pausable {
    using SafeERC20 for IERC20;

    bytes32 public constant TREASURER_ROLE = keccak256("TREASURER_ROLE");
    bytes32 public constant PRICER_ROLE = keccak256("PRICER_ROLE");

    // --- ladder -------------------------------------------------------------
    uint256 public constant TRANCHE = 100;
    uint256 public constant BAND1_END = 1_000;   // $10 steps up to here
    uint256 public constant BAND2_END = 5_000;   // $50 steps up to here
    uint256 public constant ARCU_SWITCH_AT = 2_000; // ARCU accepted beyond this
    uint256 public constant ARCU_SHARE_BPS = 5_000; // 50% of price payable in ARCU

    /// @dev A ceiling on batch size, so one purchase cannot approach the block
    ///      gas limit. Raised from 50 to 200 after ERC721Enumerable was dropped
    ///      cut per-mint cost by roughly three quarters. Buyers wanting more can
    ///      send several transactions; the ladder price is unaffected either way.
    uint256 public constant MAX_PER_TX = 200;

    // --- referrals ----------------------------------------------------------
    /**
     * @notice Licences a single referrer can be credited for, in total.
     *
     * WHY THERE IS A CAP AT ALL. Nothing stops somebody buying one licence on a
     * second wallet and naming it as their own referrer, which turns a referral
     * into a 5% discount on everything they buy afterwards. That cannot be
     * closed by checking addresses — a determined buyer has as many as they
     * like — so it is BOUNDED instead: past this many credited licences a
     * referrer earns nothing more. The purchase still goes through; only the
     * attribution stops, because reverting a legitimate sale to punish a
     * suspected one is the wrong trade.
     */
    uint256 public constant MAX_REFERRED_PER_REFERRER = 500;

    /// @notice Licences credited to each referrer so far.
    mapping(address => uint256) public referredQty;

    // --- wiring -------------------------------------------------------------
    FounderNodeLicence public immutable licence;
    ArcadeUnionToken public immutable arcu;
    IERC20 public immutable usdc;
    address public immutable treasury;
    address public immutable operations;
    uint256 public immutable saleStart;

    // --- first wave ----------------------------------------------------------
    /**
     * @notice The opening window, restricted to a named list of wallets.
     *
     * The ladder starts at $50 and climbs, so the first licences are by far the
     * cheapest and the opening minutes decide who gets them. A short list with a
     * PER-WALLET CAP is what stops fifty wallets taking everything under $140
     * and leaving the next buyer to start at $190.
     *
     * The cap is the whole point. Without it "invited early" and "bought the
     * entire cheap band" are the same thing.
     *
     * The window closes on a timestamp rather than on being filled, so an
     * invitee who does not turn up costs the sale three days and nothing else —
     * after it, the sale is open to everyone with no further action needed.
     */
    uint256 public constant WAVE_CAP_PER_WALLET = 20;

    mapping(address => bool) public waveInvited;
    mapping(address => uint256) public waveBought;
    /// @notice Unix time the restricted window ends. 0 means there is no wave
    ///         and the sale is open to anyone from the start.
    uint256 public waveEndsAt;
    uint256 public waveInvitedCount;

    // --- state --------------------------------------------------------------
    uint256 public totalUsdcCollected;
    uint256 public totalArcuBurned;

    /// @notice ARCU wei per 1 USD. At $0.001/ARCU this is 1000e18.
    uint256 public arcuPerUsd;
    uint256 public lastPriceUpdate;

    /// @notice Bounds on repricing, so the figure cannot be moved arbitrarily.
    uint256 public constant MAX_PRICE_MOVE_BPS = 2_000; // 20% per update
    uint256 public constant MIN_PRICE_INTERVAL = 1 days;

    // --- operating draw -----------------------------------------------------
    uint256 public constant PERIOD = 30 days;
    uint256 public constant OPEX_CAP_USDC = 5_000e6;    // $5,000
    uint256 public constant OPEX_SHARE_BPS = 2_000;     // 20% of period revenue

    mapping(uint256 => uint256) public periodRevenue;
    mapping(uint256 => uint256) public periodDrawn;

    // --- events -------------------------------------------------------------
    event Purchased(address indexed buyer, uint256 qty, uint256 firstId,
                    uint256 usdcPaid, uint256 arcuBurned, uint256 newTotalSold);
    /// @notice Attribution only. No value moves here — the reward is computed
    ///         off-chain from these events and settled through RewardDistributor
    ///         on the same cliff and vest as node rewards.
    event Referred(address indexed referrer, address indexed buyer,
                   uint256 qty, uint256 usdValue6, uint256 referrerTotalQty);
    event WaveOpened(uint256 endsAt, uint256 invited, uint256 capPerWallet);
    event WaveInvited(address indexed wallet, bool invited);
    event ArcuPriceUpdated(uint256 oldArcuPerUsd, uint256 newArcuPerUsd);
    event OperatingDraw(uint256 indexed period, uint256 amount, uint256 periodRevenueSoFar);
    event TreasuryWithdrawal(uint256 amount);

    error ZeroAddress();
    error ZeroQuantity();
    error TooManyPerTx(uint256 requested, uint256 max);
    error PriceMovedTooFar(uint256 from, uint256 to);
    error PriceUpdateTooSoon(uint256 nextAllowed);
    error SlippageExceeded(uint256 required, uint256 maxAccepted);
    error ArcuPriceNotSet();
    error NothingToDraw();
    error ExceedsDrawCap(uint256 requested, uint256 available);
    error WaveNotInvited(address buyer);
    error WaveCapReached(uint256 alreadyBought, uint256 cap);
    error WaveAlreadyStarted();

    constructor(
        FounderNodeLicence _licence,
        ArcadeUnionToken _arcu,
        IERC20 _usdc,
        address _treasury,
        address _operations,
        address admin
    ) {
        if (address(_licence) == address(0) || address(_arcu) == address(0)
            || address(_usdc) == address(0) || _treasury == address(0)
            || _operations == address(0) || admin == address(0)) revert ZeroAddress();

        licence = _licence;
        arcu = _arcu;
        usdc = _usdc;
        treasury = _treasury;
        operations = _operations;
        saleStart = block.timestamp;

        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(TREASURER_ROLE, admin);
        _grantRole(PRICER_ROLE, admin);
    }

    // --- pricing ------------------------------------------------------------

    /**
     * @notice How many licences have been sold, read from the licence contract.
     *
     * @dev Deliberately NOT a counter held here. The ladder is priced off this
     *      number, and a counter local to the sale would reset to zero if the
     *      sale contract were ever replaced — silently re-selling the cheapest
     *      rungs while the licence pool kept its issued count. Reading the
     *      licence's own `saleMinted` means the ladder position survives a
     *      redeploy, and the two can never drift apart.
     */
    function totalSold() public view returns (uint256) {
        return licence.saleMinted();
    }

    /// @notice Ladder price of the NEXT licence, in whole USD, given how many have sold.
    function priceUSD(uint256 sold) public pure returns (uint256) {
        uint256 t = sold / TRANCHE;
        uint256 b1 = BAND1_END / TRANCHE;   // 10
        uint256 b2 = BAND2_END / TRANCHE;   // 50
        if (t < b1) return 60 + 10 * t;
        if (t < b2) return 150 + 50 * (t - b1 + 1);
        return 2150 + 100 * (t - b2 + 1);
    }

    /**
     * @notice What `qty` licences cost right now.
     * @return usdcDue      USDC required (6 decimals)
     * @return arcuDue       ARCU required, which will be burned (18 decimals)
     * @return totalUsd6     Full ladder value in USD terms (6 decimals)
     * @return arcuValueUsd6 The USD value that must be paid in ARCU (6 decimals).
     *                       Non-zero whenever any licence in this purchase falls
     *                       past ARCU_SWITCH_AT, EVEN IF arcuPerUsd is unset and
     *                       arcuDue therefore computes to zero.
     *
     * @dev Walks TRANCHE boundaries and the ARCU switch boundary, so the cost is
     *      exact regardless of where the purchase starts or how far it spans.
     */
    function quote(uint256 qty)
        public view
        returns (uint256 usdcDue, uint256 arcuDue, uint256 totalUsd6, uint256 arcuValueUsd6)
    {
        uint256 sold = totalSold();
        uint256 remaining = qty;
        uint256 usdOnly6;
        uint256 split6;

        while (remaining > 0) {
            uint256 take = TRANCHE - (sold % TRANCHE);        // rest of this tranche
            if (take > remaining) take = remaining;
            // never straddle the point where ARCU becomes payable
            if (sold < ARCU_SWITCH_AT && sold + take > ARCU_SWITCH_AT) {
                take = ARCU_SWITCH_AT - sold;
            }
            uint256 amount6 = priceUSD(sold) * take * 1e6;
            if (sold < ARCU_SWITCH_AT) usdOnly6 += amount6;
            else split6 += amount6;

            sold += take;
            remaining -= take;
        }

        arcuValueUsd6 = (split6 * ARCU_SHARE_BPS) / 10_000;
        usdcDue = usdOnly6 + (split6 - arcuValueUsd6);
        arcuDue = (arcuValueUsd6 * arcuPerUsd) / 1e6;
        totalUsd6 = usdOnly6 + split6;
    }

    // --- buying -------------------------------------------------------------

    /**
     * @notice Buy `qty` licences.
     * @param maxUsdc Most USDC the buyer will pay. Protects against the ladder
     *                stepping up between quote and execution.
     * @param maxArcu Most ARCU the buyer will have burned.
     *
     * Requires prior approval of this contract for both tokens.
     */
    function buy(uint256 qty, uint256 maxUsdc, uint256 maxArcu)
        external nonReentrant whenNotPaused
    {
        _buy(qty, maxUsdc, maxArcu, address(0));
    }

    /**
     * @notice Buy, crediting somebody for the referral.
     *
     * @param referrer any address other than the buyer. No licence needed. A
     *        referrer who is the buyer, or who has hit the cap, is ignored
     *        rather than rejected — the sale is the point, not the referral.
     *        Whether the referral is actually PAID is decided at settlement.
     */
    function buyWithReferral(uint256 qty, uint256 maxUsdc, uint256 maxArcu, address referrer)
        external nonReentrant whenNotPaused
    {
        _buy(qty, maxUsdc, maxArcu, referrer);
    }

    function _buy(uint256 qty, uint256 maxUsdc, uint256 maxArcu, address referrer)
        private
    {
        if (qty == 0) revert ZeroQuantity();
        if (qty > MAX_PER_TX) revert TooManyPerTx(qty, MAX_PER_TX);
        _checkWave(qty);

        (uint256 usdcDue, uint256 arcuDue, , uint256 arcuValueUsd6) = quote(qty);
        // Key off the USD value owed in ARCU, not off arcuDue: with arcuPerUsd
        // unset, arcuDue is zero and a naive check would wave the buyer through
        // at half price having burned nothing.
        if (arcuValueUsd6 > 0 && arcuPerUsd == 0) revert ArcuPriceNotSet();
        if (usdcDue > maxUsdc) revert SlippageExceeded(usdcDue, maxUsdc);
        if (arcuDue > maxArcu) revert SlippageExceeded(arcuDue, maxArcu);

        // effects before interactions
        uint256 firstId = licence.totalSupply() + 1;
        totalUsdcCollected += usdcDue;
        periodRevenue[currentPeriod()] += usdcDue;
        if (arcuDue > 0) totalArcuBurned += arcuDue;

        // interactions
        usdc.safeTransferFrom(msg.sender, address(this), usdcDue);
        if (arcuDue > 0) {
            // Burned, not held. Supply actually falls; it is not parked in a wallet.
            arcu.burnFrom(msg.sender, arcuDue);
        }
        licence.mintSale(msg.sender, qty);

        emit Purchased(msg.sender, qty, firstId, usdcDue, arcuDue, totalSold());

        if (_creditable(referrer)) {
            uint256 credited = qty;
            uint256 room = MAX_REFERRED_PER_REFERRER - referredQty[referrer];
            if (credited > room) credited = room;          // partial credit, never negative
            referredQty[referrer] += credited;
            // usdValue6 is the WHOLE purchase in USD terms, including the half
            // paid in ARCU, so a referral is worth the same either way a buyer
            // chooses to pay. Scaled to the credited share.
            uint256 usdValue6 = ((usdcDue + arcuValueUsd6) * credited) / qty;
            emit Referred(referrer, msg.sender, credited, usdValue6, referredQty[referrer]);
        }
    }

    /// @dev A referrer must be somebody who already bought in, must not be the
    ///      buyer, and must have room left under the cap.
    /**
     * @dev A referrer does NOT need to hold a licence. Somebody with a few
     *      friends who buy should earn from it, and requiring a licence first
     *      makes the programme useless to exactly the members it is meant for.
     *
     *      What that removes is a cost: self-referral used to mean buying a
     *      second licence first. So the cost moves rather than disappearing —
     *      this contract records ATTRIBUTION ONLY, no value moves here, and the
     *      coordinator decides at settlement whether a referrer is a real
     *      member. That check belongs off-chain, where identity lives and where
     *      the rule can change without a redeploy.
     *
     *      Retained here: a buyer cannot refer themselves, and the 500 cap
     *      bounds any attribution that slips past the settlement check.
     */
    function _creditable(address referrer) private view returns (bool) {
        if (referrer == address(0) || referrer == msg.sender) return false;
        return referredQty[referrer] < MAX_REFERRED_PER_REFERRER;
    }

    /// @notice Licences this referrer can still be credited for.
    function referralRoom(address referrer) external view returns (uint256) {
        uint256 used = referredQty[referrer];
        return used >= MAX_REFERRED_PER_REFERRER ? 0 : MAX_REFERRED_PER_REFERRER - used;
    }

    // --- ARCU price ---------------------------------------------------------

    /**
     * @notice Set how many ARCU wei one USD buys.
     * @dev A DEX TWAP would be trustless but is manipulable while the pool is
     *      thin, and pool depth is the tightest constraint in this design — an
     *      attacker could push the price down and buy licences cheaply. An
     *      admin-set figure with a movement bound and a minimum interval is
     *      centralised but not trader-manipulable, and every change is logged.
     *      Revisit once the pool is deep enough that a TWAP cannot be moved.
     */
    // --- first wave -----------------------------------------------------------

    /// @notice True while the restricted window is open.
    function waveActive() public view returns (bool) {
        return waveEndsAt != 0 && block.timestamp < waveEndsAt;
    }

    /// @notice What this wallet may still buy right now. Unlimited once the
    ///         wave is over, so it reports the per-transaction maximum then.
    function waveRemaining(address wallet) external view returns (uint256) {
        if (!waveActive()) return MAX_PER_TX;
        if (!waveInvited[wallet]) return 0;
        uint256 used = waveBought[wallet];
        return used >= WAVE_CAP_PER_WALLET ? 0 : WAVE_CAP_PER_WALLET - used;
    }

    function _checkWave(uint256 qty) private {
        if (!waveActive()) return;
        if (!waveInvited[msg.sender]) revert WaveNotInvited(msg.sender);
        uint256 used = waveBought[msg.sender];
        if (used + qty > WAVE_CAP_PER_WALLET) revert WaveCapReached(used, WAVE_CAP_PER_WALLET);
        waveBought[msg.sender] = used + qty;
    }

    /**
     * @notice Invite or remove wallets before the wave opens.
     * @dev Only before it starts. Adding a wallet mid-wave would let the list be
     *      edited while the cheapest licences are being taken, which is the one
     *      moment it must be fixed and published.
     */
    function setInvited(address[] calldata wallets, bool invited)
        external onlyRole(DEFAULT_ADMIN_ROLE)
    {
        if (waveEndsAt != 0) revert WaveAlreadyStarted();
        for (uint256 i = 0; i < wallets.length; ++i) {
            address w = wallets[i];
            if (w == address(0)) revert ZeroAddress();
            if (waveInvited[w] != invited) {
                waveInvited[w] = invited;
                invited ? waveInvitedCount++ : waveInvitedCount--;
                emit WaveInvited(w, invited);
            }
        }
    }

    /**
     * @notice Open the restricted window for `durationSeconds`.
     * @dev One way. There is no close and no extend: a window that can be moved
     *      while it is running is not a published deadline, and the people who
     *      did turn up on time would have no way to know it had changed.
     */
    function openWave(uint256 durationSeconds) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (waveEndsAt != 0) revert WaveAlreadyStarted();
        waveEndsAt = block.timestamp + durationSeconds;
        emit WaveOpened(waveEndsAt, waveInvitedCount, WAVE_CAP_PER_WALLET);
    }

    function setArcuPerUsd(uint256 newRate) external onlyRole(PRICER_ROLE) {
        if (newRate == 0) revert ArcuPriceNotSet();
        uint256 old = arcuPerUsd;

        if (old != 0) {
            if (block.timestamp < lastPriceUpdate + MIN_PRICE_INTERVAL) {
                revert PriceUpdateTooSoon(lastPriceUpdate + MIN_PRICE_INTERVAL);
            }
            uint256 maxUp = old + (old * MAX_PRICE_MOVE_BPS) / 10_000;
            uint256 maxDown = old - (old * MAX_PRICE_MOVE_BPS) / 10_000;
            if (newRate > maxUp || newRate < maxDown) revert PriceMovedTooFar(old, newRate);
        }

        arcuPerUsd = newRate;
        lastPriceUpdate = block.timestamp;
        emit ArcuPriceUpdated(old, newRate);
    }

    // --- treasury and operating draw ---------------------------------------

    function currentPeriod() public view returns (uint256) {
        return (block.timestamp - saleStart) / PERIOD;
    }

    /// @notice USDC still drawable for working costs this period.
    function drawableNow() public view returns (uint256) {
        uint256 p = currentPeriod();
        uint256 allowed = (periodRevenue[p] * OPEX_SHARE_BPS) / 10_000;
        if (allowed > OPEX_CAP_USDC) allowed = OPEX_CAP_USDC;
        uint256 drawn = periodDrawn[p];
        if (drawn >= allowed) return 0;
        uint256 remaining = allowed - drawn;
        uint256 held = usdc.balanceOf(address(this));
        return remaining > held ? held : remaining;
    }

    /// @notice Draw working costs to the operations wallet, within the cap.
    function drawOperating(uint256 amount) external onlyRole(TREASURER_ROLE) nonReentrant {
        uint256 available = drawableNow();
        if (available == 0) revert NothingToDraw();
        if (amount > available) revert ExceedsDrawCap(amount, available);

        uint256 p = currentPeriod();
        periodDrawn[p] += amount;
        usdc.safeTransfer(operations, amount);
        emit OperatingDraw(p, amount, periodRevenue[p]);
    }

    /// @notice Move USDC to the treasury, for liquidity. Treasury is immutable,
    ///         so this cannot be redirected to an arbitrary address later.
    function withdrawToTreasury(uint256 amount) external onlyRole(TREASURER_ROLE) nonReentrant {
        usdc.safeTransfer(treasury, amount);
        emit TreasuryWithdrawal(amount);
    }

    // --- admin --------------------------------------------------------------

    function pause() external onlyRole(DEFAULT_ADMIN_ROLE) { _pause(); }
    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) { _unpause(); }
}
