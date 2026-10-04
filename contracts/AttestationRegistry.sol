// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";

/**
 * @title AttestationRegistry
 * @notice Batches of things games vouch for: a first clear, a campaign
 *         finished, a launch-day session. Published as a Merkle root, checkable
 *         against the entries behind it, and claimable by whoever is in it.
 *
 * WHY THIS EXISTS SEPARATELY FROM LEADERBOARDS
 *   A leaderboard answers "who came where", which needs ranking, tie-breaking
 *   and a prize pot. Most of what a game wants to record is simpler: something
 *   happened, to this player, once. Ranking that would be meaningless and
 *   attaching a pot to it would be beside the point.
 *
 *   So this is the same machinery with the competition removed — publish a
 *   root, let it be checked, then let people claim. It deliberately holds no
 *   money at all, which is why it needs no escrow, no payout curve and no
 *   reclaim path.
 *
 * THE LEAF IS THE SAME SHAPE AS A LEADERBOARD PLACING
 *   keccak(keccak(abi.encode(batchId, account, code))). A placing puts a rank
 *   in `code`; an attestation puts an identifier for what is being attested. One
 *   verification path serves both, so a contract minting against either does not
 *   need to care which it came from.
 *
 * WHAT IT DOES NOT DO
 *   It cannot tell a true claim from a false one. A game that signs nonsense
 *   publishes nonsense. What it provides is that the nonsense is PUBLISHED,
 *   attributable, and identical for everyone who checks — and that there is a
 *   window in which it can be withdrawn before anything is minted against it.
 */
contract AttestationRegistry is AccessControl {
    bytes32 public constant OPERATOR_ROLE = keccak256("OPERATOR_ROLE");
    /// @notice Separate from the operator on purpose. A guardian that is also
    ///         the publisher guards nothing.
    bytes32 public constant GUARDIAN_ROLE = keccak256("GUARDIAN_ROLE");

    struct Batch {
        bytes32 root;
        uint64  publishedAt;
        uint64  disputeWindow;
        bool    cancelled;
        string  game;
        string  dataURI;      // where the signed entries behind the root live
    }

    mapping(bytes32 => Batch) public batches;
    mapping(bytes32 => bool) public exists;

    event BatchPublished(bytes32 indexed batchId, string game, bytes32 root,
                         string dataURI, uint256 claimableFrom);
    event BatchCancelled(bytes32 indexed batchId, bytes32 root, address indexed by);

    error BatchExists();
    error NoSuchBatch();
    error EmptyRoot();
    error DisputeWindowTooShort();
    error AlreadyCancelled();
    error WindowPassed();
    error ZeroAddress();

    uint256 public constant MIN_DISPUTE_WINDOW = 1 hours;

    constructor(address admin) {
        if (admin == address(0)) revert ZeroAddress();
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
    }

    /**
     * @notice Publish a batch of attestations.
     * @param dataURI where the signed entries can be fetched and recomputed. A
     *        root nobody can rebuild is an assertion, not a record.
     */
    function publishBatch(
        bytes32 batchId, string calldata game, bytes32 root,
        string calldata dataURI, uint64 disputeWindow
    ) external onlyRole(OPERATOR_ROLE) {
        if (exists[batchId]) revert BatchExists();
        if (root == bytes32(0)) revert EmptyRoot();
        if (disputeWindow < MIN_DISPUTE_WINDOW) revert DisputeWindowTooShort();

        batches[batchId] = Batch({
            root: root, publishedAt: uint64(block.timestamp), disputeWindow: disputeWindow,
            cancelled: false, game: game, dataURI: dataURI
        });
        exists[batchId] = true;

        emit BatchPublished(batchId, game, root, dataURI, block.timestamp + disputeWindow);
    }

    /// @notice Withdraw a batch during its window. A cancelled batch id is spent
    ///         for good — a corrected batch is published under a new one, so a
    ///         bad record cannot be quietly swapped for a different one.
    function cancelBatch(bytes32 batchId) external onlyRole(GUARDIAN_ROLE) {
        if (!exists[batchId]) revert NoSuchBatch();
        Batch storage b = batches[batchId];
        if (b.cancelled) revert AlreadyCancelled();
        if (block.timestamp >= b.publishedAt + b.disputeWindow) revert WindowPassed();
        b.cancelled = true;
        emit BatchCancelled(batchId, b.root, msg.sender);
    }

    /**
     * @notice The batch's root, and whether it has settled past its window.
     * @dev Deliberately the same signature as LeaderboardPrizePool.result, so
     *      anything minting against a published record treats the two alike.
     */
    function result(bytes32 batchId) external view returns (bytes32 root, bool settled) {
        if (!exists[batchId]) revert NoSuchBatch();
        Batch storage b = batches[batchId];
        if (b.cancelled) return (bytes32(0), false);
        root = b.root;
        settled = root != bytes32(0) && block.timestamp >= b.publishedAt + b.disputeWindow;
    }
}
