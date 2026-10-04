// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/**
 * @title LeaderboardPrizePool
 * @notice Prize pools for game leaderboards. One contract, many boards, any
 *         ERC-20 per board. Ranking happens off-chain; this contract holds the
 *         prize, fixes what each place is worth, and pays out against a
 *         published result.
 *
 * WHY THE LEAF CARRIES A RANK AND NOT AN AMOUNT
 *   The obvious design puts each winner's amount in the Merkle leaf. That hands
 *   whoever publishes the result complete freedom over the money: they could
 *   award first place a hundred times the pot and the contract would pay it.
 *
 *   Here a leaf is (boardId, account, rank) and the contract computes the amount
 *   itself from the payout curve fixed when the board was created:
 *
 *       amount = prizePool x shareBps[rank - 1] / 10_000
 *
 *   So the publisher's discretion is reduced to ORDERING, which is exactly the
 *   part anyone can recompute from the published entries. What a place is worth
 *   was settled before anyone played and cannot be changed afterwards.
 *
 * WHY THE POOL IS SNAPSHOT AT PUBLICATION
 *   Anyone can add to a board's pot, including sponsors, at any time before the
 *   result is published. If amounts were derived from the live balance, a
 *   transfer arriving between two claims would change what later winners got.
 *   Publishing freezes `prizePool`, so every winner is paid from the same figure.
 *
 * WHY A DISPUTE WINDOW
 *   The contract cannot tell a correct ranking from a fabricated one. A result
 *   is inert until `disputeWindow` has passed, so the published entry data can
 *   be recomputed and compared while nothing can be withdrawn, and a guardian
 *   can cancel it. Same reasoning as RewardDistributor's root delay.
 *
 * WHAT THIS CONTRACT DOES NOT DO
 *   It does not know what a score means, and it never sees one. A leaderboard is
 *   only as honest as whoever signs the entries: a game with no authoritative
 *   server cannot secure a prize board, and should run one without a prize.
 *   Stated here because the contract looks like it is protecting more than it is.
 */
contract LeaderboardPrizePool is AccessControl, ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// @notice Creates boards and publishes results.
    bytes32 public constant OPERATOR_ROLE = keccak256("OPERATOR_ROLE");
    /// @notice Can cancel a result inside its dispute window. Deliberately a
    ///         separate role — a guardian that is also the operator guards nothing.
    bytes32 public constant GUARDIAN_ROLE = keccak256("GUARDIAN_ROLE");

    uint16 public constant BPS = 10_000;
    /// @notice Upper bound on paid places. Keeps board creation a bounded cost.
    uint256 public constant MAX_PLACES = 1_000;
    /// @notice Shortest dispute window an operator may set.
    uint256 public constant MIN_DISPUTE_WINDOW = 1 hours;

    struct Board {
        IERC20  token;
        address funder;          // receives anything left over
        uint64  opensAt;
        uint64  closesAt;
        uint64  disputeWindow;
        uint64  publishedAt;
        bool    highScoreWins;   // false: lower is better, for time trials
        bool    cancelled;
        bytes32 root;
        string  dataURI;         // where the entries behind the ranking are published
        uint256 funded;          // total pulled in so far
        uint256 prizePool;       // frozen at publication; amounts derive from this
        uint256 paidOut;
        uint16[] shareBps;       // shareBps[i] is place i+1; sums to BPS
    }

    mapping(bytes32 => Board) private boards;
    mapping(bytes32 => bool) public exists;
    /// @notice boardId => account => claimed. A board settles once, so this is a
    ///         flag rather than a running total.
    mapping(bytes32 => mapping(address => bool)) public hasClaimed;

    event BoardCreated(bytes32 indexed boardId, address indexed token, address indexed funder,
                       uint64 opensAt, uint64 closesAt, bool highScoreWins, uint256 places);
    event BoardFunded(bytes32 indexed boardId, address indexed from, uint256 amount, uint256 totalFunded);
    event ResultsPublished(bytes32 indexed boardId, bytes32 root, uint256 prizePool,
                           string dataURI, uint256 claimableFrom);
    event ResultsCancelled(bytes32 indexed boardId, bytes32 root, address indexed by);
    event PrizeClaimed(bytes32 indexed boardId, address indexed account, uint256 rank, uint256 amount);
    event Reclaimed(bytes32 indexed boardId, address indexed to, uint256 amount);

    error ZeroAddress();
    error BoardExists();
    error NoSuchBoard();
    error BadWindow();
    error BadShares();
    error TooManyPlaces();
    error DisputeWindowTooShort();
    error NotClosed();
    error AlreadyPublished();
    error NothingPublished();
    error ResultsAreCancelled();
    error StillInDispute(uint256 claimableFrom);
    error AlreadyClaimed();
    error BadProof();
    error BadRank();
    error NothingToPay();
    error NotFunder();
    error PoolExceedsFunding(uint256 pool, uint256 held);

    constructor(address admin) {
        if (admin == address(0)) revert ZeroAddress();
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
    }

    // ---------------------------------------------------------------------
    // Creating and funding
    // ---------------------------------------------------------------------

    /**
     * @notice Create a board. The payout curve is fixed here and forever.
     * @param shareBps Basis points per place, highest first. [10000] is
     *        winner-take-all; [5000,3000,2000] is a 50/30/20 podium; ten equal
     *        places is [1000] x 10. Must sum to exactly 10,000.
     */
    function createBoard(
        bytes32 boardId,
        IERC20 token_,
        address funder,
        uint64 opensAt,
        uint64 closesAt,
        uint64 disputeWindow,
        bool highScoreWins,
        uint16[] calldata shareBps
    ) external onlyRole(OPERATOR_ROLE) {
        if (exists[boardId]) revert BoardExists();
        if (address(token_) == address(0) || funder == address(0)) revert ZeroAddress();
        if (closesAt <= opensAt) revert BadWindow();
        if (disputeWindow < MIN_DISPUTE_WINDOW) revert DisputeWindowTooShort();
        if (shareBps.length == 0) revert BadShares();
        if (shareBps.length > MAX_PLACES) revert TooManyPlaces();

        uint256 sum;
        for (uint256 i; i < shareBps.length; ++i) {
            if (shareBps[i] == 0) revert BadShares();   // a paid place worth nothing is a mistake
            sum += shareBps[i];
        }
        if (sum != BPS) revert BadShares();

        Board storage b = boards[boardId];
        b.token = token_;
        b.funder = funder;
        b.opensAt = opensAt;
        b.closesAt = closesAt;
        b.disputeWindow = disputeWindow;
        b.highScoreWins = highScoreWins;
        b.shareBps = shareBps;
        exists[boardId] = true;

        emit BoardCreated(boardId, address(token_), funder, opensAt, closesAt,
                          highScoreWins, shareBps.length);
    }

    /// @notice Add to a board's pot. Open to anyone, so a sponsor can top up a
    ///         board they do not run. Closed once results are published.
    function fund(bytes32 boardId, uint256 amount) external nonReentrant {
        Board storage b = _board(boardId);
        if (b.root != bytes32(0)) revert AlreadyPublished();
        if (b.cancelled) revert ResultsAreCancelled();
        if (amount == 0) revert NothingToPay();

        uint256 before = b.token.balanceOf(address(this));
        b.token.safeTransferFrom(msg.sender, address(this), amount);
        // Credit what actually arrived, so a fee-on-transfer token cannot leave
        // the board promising more than it holds.
        uint256 received = b.token.balanceOf(address(this)) - before;
        b.funded += received;

        emit BoardFunded(boardId, msg.sender, received, b.funded);
    }

    // ---------------------------------------------------------------------
    // Results
    // ---------------------------------------------------------------------

    /**
     * @notice Publish the final ranking as a Merkle root over (boardId, account, rank).
     * @param dataURI Where the signed entries behind this ranking are published.
     *        A ranking nobody can recompute is not a result, it is an assertion.
     */
    function publishResults(bytes32 boardId, bytes32 root, string calldata dataURI)
        external onlyRole(OPERATOR_ROLE)
    {
        Board storage b = _board(boardId);
        if (b.cancelled) revert ResultsAreCancelled();
        if (b.root != bytes32(0)) revert AlreadyPublished();
        if (block.timestamp < b.closesAt) revert NotClosed();
        if (root == bytes32(0)) revert NothingPublished();
        if (b.funded == 0) revert NothingToPay();

        // The pot is frozen here so every winner is paid from one figure.
        uint256 held = b.token.balanceOf(address(this));
        if (b.funded > held) revert PoolExceedsFunding(b.funded, held);

        b.root = root;
        b.prizePool = b.funded;
        b.dataURI = dataURI;
        b.publishedAt = uint64(block.timestamp);

        emit ResultsPublished(boardId, root, b.prizePool, dataURI,
                              block.timestamp + b.disputeWindow);
    }

    /// @notice Void a published result during its dispute window. The pot stays
    ///         put: a cancelled board can be re-published only by creating a new
    ///         one, which keeps a bad result from being quietly swapped for another.
    function cancelResults(bytes32 boardId) external onlyRole(GUARDIAN_ROLE) {
        Board storage b = _board(boardId);
        if (b.root == bytes32(0)) revert NothingPublished();
        if (b.cancelled) revert ResultsAreCancelled();
        if (block.timestamp >= b.publishedAt + b.disputeWindow) revert StillInDispute(0);

        bytes32 was = b.root;
        b.cancelled = true;
        emit ResultsCancelled(boardId, was, msg.sender);
    }

    // ---------------------------------------------------------------------
    // Claiming
    // ---------------------------------------------------------------------

    /// @notice What place `rank` is worth on this board once results are published.
    function prizeFor(bytes32 boardId, uint256 rank) public view returns (uint256) {
        Board storage b = boards[boardId];
        if (!exists[boardId]) revert NoSuchBoard();
        if (rank == 0 || rank > b.shareBps.length) revert BadRank();
        uint256 pool = b.prizePool == 0 ? b.funded : b.prizePool;
        return (pool * b.shareBps[rank - 1]) / BPS;
    }

    function claim(bytes32 boardId, uint256 rank, bytes32[] calldata proof)
        external nonReentrant
    {
        Board storage b = _board(boardId);
        if (b.root == bytes32(0)) revert NothingPublished();
        if (b.cancelled) revert ResultsAreCancelled();

        uint256 claimableFrom = b.publishedAt + b.disputeWindow;
        if (block.timestamp < claimableFrom) revert StillInDispute(claimableFrom);
        if (hasClaimed[boardId][msg.sender]) revert AlreadyClaimed();
        if (rank == 0 || rank > b.shareBps.length) revert BadRank();

        bytes32 leaf = keccak256(bytes.concat(keccak256(abi.encode(boardId, msg.sender, rank))));
        if (!MerkleProof.verify(proof, b.root, leaf)) revert BadProof();

        uint256 amount = (b.prizePool * b.shareBps[rank - 1]) / BPS;
        if (amount == 0) revert NothingToPay();

        hasClaimed[boardId][msg.sender] = true;
        b.paidOut += amount;

        b.token.safeTransfer(msg.sender, amount);
        emit PrizeClaimed(boardId, msg.sender, rank, amount);
    }

    /**
     * @notice Return what a board cannot pay out to its funder: rounding dust,
     *         the pot of a cancelled board, and places nobody claimed once the
     *         grace period has passed.
     */
    function reclaim(bytes32 boardId, uint256 unclaimedGrace) external nonReentrant {
        Board storage b = _board(boardId);
        if (msg.sender != b.funder) revert NotFunder();

        uint256 amount;
        if (b.cancelled) {
            amount = b.funded - b.paidOut;
            b.funded = b.paidOut;
        } else {
            if (b.root == bytes32(0)) revert NothingPublished();
            if (block.timestamp < b.publishedAt + b.disputeWindow + unclaimedGrace
                || unclaimedGrace < 30 days) revert StillInDispute(0);
            amount = b.token.balanceOf(address(this)) < (b.prizePool - b.paidOut)
                ? b.token.balanceOf(address(this))
                : b.prizePool - b.paidOut;
            b.paidOut = b.prizePool;
        }
        if (amount == 0) revert NothingToPay();

        b.token.safeTransfer(b.funder, amount);
        emit Reclaimed(boardId, b.funder, amount);
    }

    // ---------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------

    /// @dev Returned as a struct rather than fourteen values: the tuple form
    ///      overflows the stack, and enabling via-IR to work around that would
    ///      change how every other contract in this repo compiles.
    function getBoard(bytes32 boardId) external view returns (Board memory) {
        if (!exists[boardId]) revert NoSuchBoard();
        return boards[boardId];
    }

    /**
     * @notice A board's result, for other contracts to build on.
     * @return root   the published ranking, or zero if nothing stands
     * @return settled true once the dispute window has passed and the result holds
     *
     * @dev Anything minting off the back of a placing — a commemorative token,
     *      say — must wait for `settled`, not merely for a root to exist. A root
     *      inside its dispute window can still be cancelled, and a token minted
     *      against a cancelled result cannot be un-minted.
     */
    function result(bytes32 boardId) external view returns (bytes32 root, bool settled) {
        Board storage b = boards[boardId];
        if (!exists[boardId]) revert NoSuchBoard();
        if (b.cancelled) return (bytes32(0), false);
        root = b.root;
        settled = root != bytes32(0) && block.timestamp >= b.publishedAt + b.disputeWindow;
    }

    function places(bytes32 boardId) external view returns (uint256) {
        if (!exists[boardId]) revert NoSuchBoard();
        return boards[boardId].shareBps.length;
    }

    function _board(bytes32 boardId) private view returns (Board storage b) {
        if (!exists[boardId]) revert NoSuchBoard();
        b = boards[boardId];
    }
}
