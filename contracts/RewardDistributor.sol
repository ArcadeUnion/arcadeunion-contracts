// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/**
 * @title RewardDistributor
 * @notice Settles node rewards. Scoring happens off-chain; this contract only
 *         verifies a claim against a published Merkle root and pays out.
 *
 * WHY MERKLE ROOTS
 *   Paying thousands of operators nightly on-chain is prohibitively expensive.
 *   The reward engine computes allocations off-chain, publishes one root per
 *   epoch, and operators claim when they choose.
 *
 * WHY CUMULATIVE AMOUNTS
 *   A leaf carries an operator's TOTAL entitlement to date, not that epoch's
 *   delta. Missing epochs therefore costs nothing, and a claim is always
 *   "cumulative minus already claimed". It also means one proof settles any
 *   number of skipped periods.
 *
 * WHY TWO BUCKETS PER LEAF
 *   Rewards accrued before the cliff are released gradually rather than all at
 *   once, so each leaf carries them separately:
 *
 *     locked    accrued before cliffEnd, released linearly across the vest
 *     unlocked  accrued after cliffEnd, claimable immediately
 *
 *   Without the split, the entire pre-cliff balance would become sellable on a
 *   single day. For a launch at the year-1 emission rate that is roughly a
 *   billion tokens in one block — the thing the vest exists to prevent.
 *
 * STAGE 1 NOTE
 *   This contract does not compute anybody's share. It pays what the published
 *   root says, and the allocation arithmetic lives off-chain in the
 *   coordinator (`coordinator/src/scoring.js`) — see the TRUST BOUNDARY below.
 *
 *   For context only, and NOT as a guarantee this contract enforces: the pool
 *   paid scales sublinearly with participation, `emission x (counted/12,000)^alpha`
 *   with alpha below 1, divided between those same `counted` licences. Because
 *   alpha is not 1, per-licence accrual is NOT constant — it rises as
 *   participation falls. The ratio is clamped at 1, since the licence cap is
 *   12,500 against a 12,000 base, so a full network cannot pay out more than
 *   the emission. Licences held by the treasury are excluded by the engine, so
 *   a reserved licence earns nothing until it reaches a holder.
 *
 *   An earlier revision of this comment described a flat `emission / 12,000`
 *   per licence. That model is superseded; the figure divides nothing here.
 *
 * TRUST BOUNDARY, STATED PLAINLY
 *   Whoever holds PUBLISHER_ROLE decides what every operator is owed. This
 *   contract cannot tell a correct root from a fabricated one. The mitigations
 *   are that every root is announced on-chain with its totals, the underlying
 *   per-epoch data is published so anyone can rebuild the tree and compare, and
 *   the role sits apart from the treasury. That is disclosure, not trustlessness.
 */
contract RewardDistributor is AccessControl, ReentrancyGuard {
    using SafeERC20 for IERC20;

    bytes32 public constant PUBLISHER_ROLE = keccak256("PUBLISHER_ROLE");
    /// @notice Can cancel a root during its review window. Deliberately a
    ///         SEPARATE role from PUBLISHER_ROLE — a guardian that is also the
    ///         publisher guards nothing.
    bytes32 public constant GUARDIAN_ROLE = keccak256("GUARDIAN_ROLE");

    /**
     * @notice How long a newly published root waits before it can be claimed against.
     *
     * A root is the one thing here that cannot be verified by the contract: it is
     * produced off-chain, and a bug or a compromised publisher key could allocate
     * tokens to the wrong people. The delay exists so the published data can be
     * recomputed and compared while the root is still inert, and so a guardian can
     * cancel it if it is wrong.
     *
     * Note the delay is on the ROOT, not on each claim. Delaying individual claims
     * would inconvenience every operator every time while doing nothing an
     * attacker could not simply wait out. Delaying the root puts the pause on the
     * thing that actually needs checking, and only once per period.
     */
    uint256 public immutable rootDelay;

    IERC20 public immutable token;

    /// @notice When the locked tranche starts releasing.
    uint256 public immutable cliffEnd;
    /// @notice How long the locked tranche takes to release once it starts.
    uint256 public immutable vestDuration;

    /// @notice Latest published epoch. Epoch 0 means nothing published yet.
    uint256 public currentEpoch;
    /// @notice Merkle root for each epoch. The newest is the one claims verify against.
    mapping(uint256 => bytes32) public roots;
    /// @notice Totals committed with each root, so allocations can be reconciled
    ///         against the emission actually minted for the period.
    mapping(uint256 => uint256) public epochTotalLocked;
    mapping(uint256 => uint256) public epochTotalUnlocked;
    /// @notice Off-chain location of the data behind each root, so a third party
    ///         can rebuild the tree. A root nobody can reproduce is not transparency.
    mapping(uint256 => string) public epochDataURI;
    /// @notice When each root was published, for the review window.
    mapping(uint256 => uint256) public rootPublishedAt;

    mapping(address => uint256) public lockedClaimed;
    mapping(address => uint256) public unlockedClaimed;

    uint256 public totalClaimed;

    event RootPublished(uint256 indexed epoch, bytes32 root, uint256 totalLocked,
                        uint256 totalUnlocked, string dataURI, uint256 claimableFrom);
    event RootCancelled(uint256 indexed epoch, bytes32 root, address indexed by);
    event Claimed(address indexed account, uint256 fromLocked, uint256 fromUnlocked, uint256 total);

    error ZeroAddress();
    error NoRoot();
    error BadProof();
    error NothingToClaim();
    error EpochNotSequential(uint256 expected, uint256 got);
    error TotalsWentBackwards();
    error InsufficientBalance(uint256 needed, uint256 held);
    error RootAlreadyActive(uint256 epoch);
    error NothingToCancel();

    constructor(IERC20 _token, uint256 _cliffEnd, uint256 _vestDuration,
                uint256 _rootDelay, address admin) {
        if (address(_token) == address(0) || admin == address(0)) revert ZeroAddress();
        token = _token;
        cliffEnd = _cliffEnd;
        vestDuration = _vestDuration;
        rootDelay = _rootDelay;
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(PUBLISHER_ROLE, admin);
        _grantRole(GUARDIAN_ROLE, admin);
    }

    // --- review window ------------------------------------------------------

    /// @notice The newest epoch whose review window has elapsed. Claims verify
    ///         against this, never against a root that is still under review.
    function activeEpoch() public view returns (uint256) {
        uint256 e = currentEpoch;
        if (e == 0) return 0;
        if (block.timestamp >= rootPublishedAt[e] + rootDelay) return e;
        return e - 1;   // the previous root stays claimable meanwhile
    }

    /// @notice Seconds until the newest root becomes claimable. Zero if already active.
    function timeUntilActive() external view returns (uint256) {
        uint256 e = currentEpoch;
        if (e == 0) return 0;
        uint256 at = rootPublishedAt[e] + rootDelay;
        return block.timestamp >= at ? 0 : at - block.timestamp;
    }

    /**
     * @notice Cancel the newest root while it is still under review.
     * @dev Only possible before the window elapses — once a root is active,
     *      someone may already have claimed against it and reversing would strand
     *      tokens. The previous root simply becomes current again.
     */
    function cancelRoot(uint256 epoch) external onlyRole(GUARDIAN_ROLE) {
        if (epoch == 0 || epoch != currentEpoch) revert NothingToCancel();
        if (block.timestamp >= rootPublishedAt[epoch] + rootDelay) revert RootAlreadyActive(epoch);

        bytes32 dead = roots[epoch];
        delete roots[epoch];
        delete epochTotalLocked[epoch];
        delete epochTotalUnlocked[epoch];
        delete epochDataURI[epoch];
        delete rootPublishedAt[epoch];
        currentEpoch = epoch - 1;

        emit RootCancelled(epoch, dead, msg.sender);
    }

    // --- vesting ------------------------------------------------------------

    /// @notice Fraction of the locked tranche released so far, scaled to 1e18.
    function vestedFraction() public view returns (uint256) {
        if (block.timestamp < cliffEnd) return 0;
        if (vestDuration == 0) return 1e18;
        uint256 elapsed = block.timestamp - cliffEnd;
        if (elapsed >= vestDuration) return 1e18;
        return (elapsed * 1e18) / vestDuration;
    }

    // --- publishing ---------------------------------------------------------

    /**
     * @notice Publish the root for the next epoch.
     * @param dataURI Where the per-epoch allocation data can be fetched, so the
     *                tree can be rebuilt and the root checked independently.
     *
     * @dev Epochs must be sequential, and cumulative totals can never decrease —
     *      a root that reduced someone's entitlement would strand tokens they had
     *      already been told were theirs.
     */
    function publishRoot(
        uint256 epoch,
        bytes32 root,
        uint256 totalLocked,
        uint256 totalUnlocked,
        string calldata dataURI
    ) external onlyRole(PUBLISHER_ROLE) {
        if (epoch != currentEpoch + 1) revert EpochNotSequential(currentEpoch + 1, epoch);
        if (totalLocked < epochTotalLocked[currentEpoch] ||
            totalUnlocked < epochTotalUnlocked[currentEpoch]) revert TotalsWentBackwards();

        currentEpoch = epoch;
        roots[epoch] = root;
        epochTotalLocked[epoch] = totalLocked;
        epochTotalUnlocked[epoch] = totalUnlocked;
        epochDataURI[epoch] = dataURI;

        rootPublishedAt[epoch] = block.timestamp;
        emit RootPublished(epoch, root, totalLocked, totalUnlocked, dataURI,
                           block.timestamp + rootDelay);
    }

    // --- claiming -----------------------------------------------------------

    function _leaf(address account, uint256 lockedCumulative, uint256 unlockedCumulative)
        internal pure returns (bytes32)
    {
        // Double-hashed to keep a leaf from ever being mistaken for an inner node.
        return keccak256(bytes.concat(keccak256(abi.encode(account, lockedCumulative, unlockedCumulative))));
    }

    /// @notice What `account` could claim right now given its cumulative figures.
    function claimable(address account, uint256 lockedCumulative, uint256 unlockedCumulative)
        public view returns (uint256 fromLocked, uint256 fromUnlocked)
    {
        uint256 releasedLocked = (lockedCumulative * vestedFraction()) / 1e18;
        uint256 lc = lockedClaimed[account];
        fromLocked = releasedLocked > lc ? releasedLocked - lc : 0;

        uint256 uc = unlockedClaimed[account];
        fromUnlocked = unlockedCumulative > uc ? unlockedCumulative - uc : 0;
    }

    /**
     * @notice Claim everything currently available.
     * @param lockedCumulative   total accrued before the cliff, per the latest root
     * @param unlockedCumulative total accrued after the cliff, per the latest root
     */
    function claim(uint256 lockedCumulative, uint256 unlockedCumulative, bytes32[] calldata proof)
        external nonReentrant
    {
        bytes32 root = roots[activeEpoch()];
        if (root == bytes32(0)) revert NoRoot();
        if (!MerkleProof.verify(proof, root, _leaf(msg.sender, lockedCumulative, unlockedCumulative))) {
            revert BadProof();
        }

        (uint256 fromLocked, uint256 fromUnlocked) = claimable(msg.sender, lockedCumulative, unlockedCumulative);
        uint256 total = fromLocked + fromUnlocked;
        if (total == 0) revert NothingToClaim();

        uint256 held = token.balanceOf(address(this));
        if (total > held) revert InsufficientBalance(total, held);

        lockedClaimed[msg.sender] += fromLocked;
        unlockedClaimed[msg.sender] += fromUnlocked;
        totalClaimed += total;

        token.safeTransfer(msg.sender, total);
        emit Claimed(msg.sender, fromLocked, fromUnlocked, total);
    }

    /// @notice Unclaimed balance held by this contract.
    function unclaimedBalance() external view returns (uint256) {
        return token.balanceOf(address(this));
    }
}
