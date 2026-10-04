// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {ERC721Enumerable} from "@openzeppelin/contracts/token/ERC721/extensions/ERC721Enumerable.sol";
import {ERC2981} from "@openzeppelin/contracts/token/common/ERC2981.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";

/// @dev Implemented by LeaderboardPrizePool and AttestationRegistry alike.
interface IRecordSource {
    function result(bytes32 batchId) external view returns (bytes32 root, bool settled);
}

/**
 * @title GameItems
 * @notice Player-owned items for one game. Four kinds, and the differences
 *         between them are economic rather than cosmetic.
 *
 * WHERE ITEMS COME FROM
 *   Nothing here is bought into existence. Weapons, land and blueprints are
 *   minted by the game itself when a player earns them, so every item in
 *   circulation was forged by somebody who played for it. The contract records
 *   WHO, permanently, and that record is what the ranked rule below rests on.
 *
 * PROVENANCE, AND WHO SHOULD CARE ABOUT IT
 *   Buying power is an ordinary and well-proven way to run a game, and owning
 *   the thing you bought is an improvement on the usual arrangement: spend on a
 *   weapon in a normal game and the money is gone when you stop playing, while
 *   here it can be sold on and some of it recovered. Nothing in this contract
 *   discourages that, and no item is restricted by default.
 *
 *   There is one place where bought power behaves differently, and it is narrow:
 *   a competition paying a REAL PRIZE. There, an advantage on sale is not a
 *   purchase but better odds on a payout — and it is self-funding, because the
 *   weapon can be resold once the season ends. The advantage ends up rented.
 *
 *   So this contract takes no position. It records who forged each item, which
 *   never changes and cannot be washed by a sale, and offers that fact to
 *   anyone who wants it. Whether provenance matters is decided per competition:
 *   a prize season may choose to count only self-forged equipment, and an
 *   ordinary ladder may sensibly ignore the whole question.
 *
 * MEMORIES
 *   A memory is the one kind nobody mints for you. It is claimed by proving a
 *   placing in a settled leaderboard, against the same root that pays the prize
 *   — so it is not a picture of an achievement, it is the achievement's receipt.
 *   There is exactly one first clear, and no amount of money or patience
 *   produces a second.
 */
contract GameItems is ERC721Enumerable, ERC2981, AccessControl {
    using Strings for uint256;

    /// @notice The game's own server. Mints what players earn, and nothing else.
    bytes32 public constant FORGER_ROLE = keccak256("FORGER_ROLE");

    enum Kind { WEAPON, LAND, BLUEPRINT, MEMORY }

    struct Item {
        Kind kind;
        address forgedBy;       // who earned it; never changes, even after a sale
        uint64  forgedAt;
        bytes32 origin;         // board id for a memory, else a recipe/site id
    }

    mapping(uint256 => Item) public items;
    /// @notice One memory per record per account, keyed by SOURCE AND BATCH
    ///         together — two sources are free to use the same batch id, and
    ///         keying on the batch alone would let one block the other.
    mapping(bytes32 => bool) public memoryClaimed;

    /// @notice Contracts whose published records may be claimed against here.
    ///         An open list would let anyone deploy a source that attests
    ///         whatever they like and mint against it.
    mapping(address => bool) public recordSource;

    IRecordSource public immutable leaderboards;
    string private baseURI;
    uint256 private nextId = 1;

    event Forged(uint256 indexed tokenId, address indexed to, Kind kind, bytes32 origin);
    event MemoryClaimed(uint256 indexed tokenId, address indexed to, bytes32 indexed batchId,
                        address source, uint256 code);
    event RecordSourceSet(address indexed source, bool allowed);
    event BaseURISet(string uri);

    error ZeroAddress();
    error NotAMemory();
    error MemoriesAreClaimedNotForged();
    error AlreadyClaimed();
    error ResultNotSettled();
    error BadProof();
    error SourceNotAllowed();
    error BadRank();
    error NoSuchToken();

    constructor(string memory name_, string memory symbol_, string memory baseURI_,
                address admin, address leaderboards_)
        ERC721(name_, symbol_)
    {
        if (admin == address(0)) revert ZeroAddress();
        baseURI = baseURI_;
        leaderboards = IRecordSource(leaderboards_);
        if (leaderboards_ != address(0)) {
            recordSource[leaderboards_] = true;
            emit RecordSourceSet(leaderboards_, true);
        }
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
    }

    // ---------------------------------------------------------------------
    // Forging
    // ---------------------------------------------------------------------

    /**
     * @notice Mint an item a player has earned. Called by the game.
     * @dev Memories are deliberately not mintable here. If the game could mint
     *      one, it could mint one for anybody, and the entire value of a memory
     *      is that it cannot be granted — only proved.
     */
    function forge(address to, Kind kind, bytes32 origin)
        external onlyRole(FORGER_ROLE) returns (uint256 tokenId)
    {
        if (to == address(0)) revert ZeroAddress();
        if (kind == Kind.MEMORY) revert MemoriesAreClaimedNotForged();

        tokenId = nextId++;
        items[tokenId] = Item({ kind: kind, forgedBy: to, forgedAt: uint64(block.timestamp), origin: origin });
        _safeMint(to, tokenId);
        emit Forged(tokenId, to, kind, origin);
    }

    // ---------------------------------------------------------------------
    // Memories
    // ---------------------------------------------------------------------

    /**
     * @notice Claim the memory of a published record — a leaderboard placing, or
     *         anything else a game has attested to and published.
     *
     * Permissionless on purpose: the proof is the permission. Nobody has to be
     * asked, and nobody can be denied.
     *
     * @param code what is being claimed. A rank for a placing, an identifier for
     *        an attestation. The contract does not interpret it; it only checks
     *        that this exact combination was published.
     */
    function claimRecord(address source, bytes32 batchId, uint256 code, bytes32[] calldata proof)
        public returns (uint256 tokenId)
    {
        if (!recordSource[source]) revert SourceNotAllowed();

        bytes32 slot = keccak256(abi.encode(source, batchId, msg.sender));
        if (memoryClaimed[slot]) revert AlreadyClaimed();

        (bytes32 root, bool settled) = IRecordSource(source).result(batchId);
        if (!settled) revert ResultNotSettled();

        // Identical leaf to LeaderboardPrizePool: the same proof that claims a
        // prize claims the memory, so one cannot exist without the other.
        bytes32 leaf = keccak256(bytes.concat(keccak256(abi.encode(batchId, msg.sender, code))));
        if (!MerkleProof.verify(proof, root, leaf)) revert BadProof();

        memoryClaimed[slot] = true;
        tokenId = nextId++;
        items[tokenId] = Item({ kind: Kind.MEMORY, forgedBy: msg.sender,
                                forgedAt: uint64(block.timestamp), origin: batchId });
        _safeMint(msg.sender, tokenId);
        emit MemoryClaimed(tokenId, msg.sender, batchId, source, code);
    }

    /// @notice Claim the memory of a leaderboard placing.
    function claimMemory(bytes32 boardId, uint256 rank, bytes32[] calldata proof)
        external returns (uint256)
    {
        if (rank == 0) revert BadRank();
        return claimRecord(address(leaderboards), boardId, rank, proof);
    }

    /// @notice Allow or revoke a contract whose records may be claimed against.
    function setRecordSource(address source, bool allowed) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (source == address(0)) revert ZeroAddress();
        recordSource[source] = allowed;
        emit RecordSourceSet(source, allowed);
    }

    // ---------------------------------------------------------------------
    // Provenance
    // ---------------------------------------------------------------------

    /// @notice Does this item confer a direct advantage in play?
    function isPowerItem(uint256 tokenId) public view returns (bool) {
        _requireOwned(tokenId);
        return items[tokenId].kind == Kind.WEAPON;
    }

    /// @notice True when `player` forged this item themselves rather than buying it.
    function selfForged(uint256 tokenId, address player) public view returns (bool) {
        _requireOwned(tokenId);
        return items[tokenId].forgedBy == player;
    }

    /**
     * @notice Advisory: may `player` use this item in a competition with the
     *         given policy? Nothing on-chain is gated by the answer.
     *
     * @param requireSelfForged the competition's own rule. A prize season is
     *        likely to set it; an ordinary ladder has no reason to.
     *
     * This is a question the chain can answer, not a rule it can enforce — what
     * a player equips happens inside the game. Said plainly here rather than
     * leaving the impression the contract polices play.
     */
    function eligibleFor(uint256 tokenId, address player, bool requireSelfForged)
        external view returns (bool)
    {
        _requireOwned(tokenId);
        if (!requireSelfForged) return true;              // most competitions
        Item storage it = items[tokenId];
        if (it.kind != Kind.WEAPON) return true;          // no advantage, nothing to gate
        return it.forgedBy == player;
    }

    function itemOf(uint256 tokenId) external view returns (Kind kind, address forgedBy, uint64 forgedAt, bytes32 origin) {
        _requireOwned(tokenId);
        Item storage it = items[tokenId];
        return (it.kind, it.forgedBy, it.forgedAt, it.origin);
    }

    // ---------------------------------------------------------------------
    // Admin, metadata, plumbing
    // ---------------------------------------------------------------------

    function setBaseURI(string calldata uri) external onlyRole(DEFAULT_ADMIN_ROLE) {
        baseURI = uri;
        emit BaseURISet(uri);
    }

    /// @notice Creator royalty, read by marketplaces through ERC-2981.
    function setRoyalty(address receiver, uint96 feeBps) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _setDefaultRoyalty(receiver, feeBps);
    }

    function tokenURI(uint256 tokenId) public view override returns (string memory) {
        _requireOwned(tokenId);
        return bytes(baseURI).length == 0 ? "" : string.concat(baseURI, tokenId.toString());
    }

    function supportsInterface(bytes4 id)
        public view override(ERC721Enumerable, ERC2981, AccessControl) returns (bool)
    {
        return super.supportsInterface(id);
    }
}
