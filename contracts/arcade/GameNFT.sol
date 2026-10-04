// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {ERC2981} from "@openzeppelin/contracts/token/common/ERC2981.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";

/**
 * @title GameNFT
 * @notice An ERC-721 collection for one game — characters, land, whatever the
 *         developer needs to be unique and player-owned.
 *
 * WHY THIS ONE HAS AN OWNER AND GameToken DOES NOT
 * A fungible game currency is minted once and never again, so an owner would
 * have no job. An NFT collection is different: the game mints a character when
 * a player earns one, which means somebody must hold the minting key. That
 * somebody is the developer's game server.
 *
 * The owner's power is therefore deliberately narrow — mint (up to a cap fixed
 * at construction) and point at metadata. It CANNOT:
 *   - raise maxSupply. It is immutable.
 *   - transfer, burn or freeze a token somebody else owns.
 *   - change the code. There is no proxy.
 *
 * METADATA CAN BE FROZEN, ONE WAY
 * `setBaseURI` exists because metadata hosting genuinely moves, and a collection
 * whose art 404s in three years is worse than one that can be repointed. But an
 * owner who can rewrite metadata forever can rug the art, so `freezeMetadata()`
 * makes it permanent. It only goes one way: there is no unfreeze, because an
 * owner who could thaw it never really gave the power up.
 *
 * ROYALTIES CAN BE LOWERED, NEVER RAISED
 * The collection implements ERC-2981, so a marketplace can read what the
 * creator is owed on a resale without a private arrangement with us. The rate
 * is set at creation and the ceiling is fixed there with it: `setRoyalty` can
 * move the receiver and reduce the rate, but can never exceed the maximum the
 * collection was born with. Somebody buying into a collection at 5% must not be
 * able to find it at 40% a year later, and the alternative — trusting the
 * creator not to — is not a guarantee.
 *
 * `freezeRoyalty()` works like the metadata freeze and goes one way for the
 * same reason. The marketplace applies its own cap on top of whatever is read
 * here, so a collection asking for more than the market allows is trimmed at
 * sale time rather than taken at face value.
 *
 * NOT ERC721Enumerable — on purpose, and for measured reasons. The enumerable
 * extension maintains on-chain index arrays at roughly 116,000 gas per mint
 * against about 50,000 for a plain ERC-721; on this project's own licence NFT,
 * dropping it cut a 50-mint batch by 77%. What it provides — tokenOfOwnerByIndex
 * — is reconstructed from Transfer events by every wallet, marketplace and
 * indexer that matters.
 */
contract GameNFT is ERC721, ERC2981, Ownable {
    using Strings for uint256;

    /// @notice Hard cap on how many can ever exist. Immutable.
    uint256 public immutable maxSupply;
    /// @notice The game this belongs to. Informational.
    string public gameName;

    /// @notice Ceiling the royalty can never be raised past. Immutable.
    uint96 public immutable maxRoyaltyBps;
    bool public royaltyFrozen;

    /// @notice Hard ceiling on what any collection may ask, in basis points.
    uint96 public constant ROYALTY_LIMIT_BPS = 1_000;   // 10%

    uint256 public totalMinted;
    string private _base;
    bool public metadataFrozen;

    error ZeroAddress();
    error ZeroSupply();
    error SupplyExhausted(uint256 requested, uint256 remaining);
    /// @notice A creator's cut of resales. Fits one word, travels as one slot.
    struct Royalty {
        address receiver;
        uint96  bps;
    }

    error MetadataIsFrozen();
    error RoyaltyIsFrozen();
    error RoyaltyTooHigh(uint96 asked, uint96 allowed);

    event BaseURISet(string uri);
    event MetadataFrozen();
    event RoyaltySet(address receiver, uint96 bps);
    event RoyaltyFrozen();

    constructor(
        string memory name_,
        string memory symbol_,
        string memory baseURI_,
        uint256 maxSupply_,
        address owner_,
        string memory gameName_,
        Royalty memory royalty_
    ) ERC721(name_, symbol_) Ownable(owner_) {
        if (owner_ == address(0)) revert ZeroAddress();
        if (maxSupply_ == 0) revert ZeroSupply();
        if (royalty_.bps > ROYALTY_LIMIT_BPS) revert RoyaltyTooHigh(royalty_.bps, ROYALTY_LIMIT_BPS);
        maxSupply = maxSupply_;
        _base = baseURI_;
        gameName = gameName_;

        // A rate of zero is allowed and means "no royalty", with the ceiling
        // fixed there too: a collection that launched claiming nothing cannot
        // later decide it wants a cut of resales people already priced.
        maxRoyaltyBps = royalty_.bps;
        if (royalty_.bps > 0) {
            if (royalty_.receiver == address(0)) revert ZeroAddress();
            _setDefaultRoyalty(royalty_.receiver, royalty_.bps);
            emit RoyaltySet(royalty_.receiver, royalty_.bps);
        }
    }

    /// @notice Mint one, to a player who earned it. Token ids start at 1.
    function mint(address to) external onlyOwner returns (uint256 tokenId) {
        return _mintOne(to);
    }

    /// @notice Mint several to one address in a single transaction.
    function mintBatch(address to, uint256 qty) external onlyOwner {
        if (qty == 0) revert ZeroSupply();
        uint256 remaining = maxSupply - totalMinted;
        if (qty > remaining) revert SupplyExhausted(qty, remaining);
        for (uint256 i = 0; i < qty; ++i) _mintOne(to);
    }

    function _mintOne(address to) private returns (uint256 tokenId) {
        if (to == address(0)) revert ZeroAddress();
        uint256 remaining = maxSupply - totalMinted;
        if (remaining == 0) revert SupplyExhausted(1, 0);
        tokenId = ++totalMinted;   // ids are 1..maxSupply
        _safeMint(to, tokenId);
    }

    /// @notice How many can still be minted.
    function remainingSupply() external view returns (uint256) {
        return maxSupply - totalMinted;
    }

    /// @notice Replaces the enumerable extension's version at a fraction of the gas.
    /// @dev Counts minted, not held — this collection has no burn, so they are equal.
    function totalSupply() external view returns (uint256) {
        return totalMinted;
    }

    function setBaseURI(string calldata uri) external onlyOwner {
        if (metadataFrozen) revert MetadataIsFrozen();
        _base = uri;
        emit BaseURISet(uri);
    }

    /// @notice Make the metadata pointer permanent. There is no way back.
    function freezeMetadata() external onlyOwner {
        metadataFrozen = true;
        emit MetadataFrozen();
    }

    function _baseURI() internal view override returns (string memory) {
        return _base;
    }

    // ---------------------------------------------------------------------
    // Royalty
    // ---------------------------------------------------------------------

    /// @notice Move the receiver, or lower the rate. Never raise it past the
    ///         ceiling the collection was created with.
    function setRoyalty(address receiver, uint96 bps) external onlyOwner {
        if (royaltyFrozen) revert RoyaltyIsFrozen();
        if (bps > maxRoyaltyBps) revert RoyaltyTooHigh(bps, maxRoyaltyBps);
        if (bps > 0 && receiver == address(0)) revert ZeroAddress();
        if (bps == 0) _deleteDefaultRoyalty();
        else _setDefaultRoyalty(receiver, bps);
        emit RoyaltySet(receiver, bps);
    }

    /// @notice Make the royalty permanent. There is no way back.
    function freezeRoyalty() external onlyOwner {
        royaltyFrozen = true;
        emit RoyaltyFrozen();
    }

    function supportsInterface(bytes4 iid) public view override(ERC721, ERC2981) returns (bool) {
        return super.supportsInterface(iid);
    }
}
