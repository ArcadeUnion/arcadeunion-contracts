// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {IERC1155} from "@openzeppelin/contracts/token/ERC1155/IERC1155.sol";
import {IERC2981} from "@openzeppelin/contracts/interfaces/IERC2981.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface IFactoryCollections {
    function isFactoryCollection(address collection) external view returns (bool);
}

/**
 * @title ArcadeMarketplace
 * @notice Fixed-price sales of game items on the Arcade Union L1, settled in
 *         native ARCU.
 *
 * WHY THIS EXISTS WHEN ArcadeUnionMarketplace ALREADY DOES
 *   That one settles in an ERC-20, because on the C-Chain ARCU is an ERC-20.
 *   On this chain ARCU is the native gas token and there is no ERC-20 to
 *   transfer. The choice was between wrapping native ARCU into a WARCU token so
 *   the existing contract could be reused unchanged, or paying in the native
 *   coin directly.
 *
 *   Wrapping would mean a buyer sends ARCU to a wrapper, approves the
 *   marketplace, then buys: three transactions, two of which exist only to
 *   satisfy a contract's shape, and a wrapper holding everyone's coins as a new
 *   thing to trust. Paying natively is one transaction and no approval. On a
 *   chain whose entire point is that ARCU is the money, making people wrap the
 *   money first is the wrong default.
 *
 *   So the two contracts are siblings, not versions. Neither replaces the other.
 *
 * WHAT "BURNT" MEANS HERE, PRECISELY
 *   Native coin cannot be burnt by calling burn() — there is no such function.
 *   The burn share is sent to an address nobody holds the key to. On a chain
 *   with a fixed supply and no native minter, that removes it from circulation
 *   permanently, which is the same outcome by a different route. It is reported
 *   as `totalBurned` and the coins are visible, forever, at that address: the
 *   claim can be checked rather than believed.
 *
 *   It is a sink, not a supply policy. At any volume this chain will see for a
 *   long time it is a rounding error against 100,000,000 ARCU, and saying
 *   otherwise would be a lie with a number attached.
 *
 * THE ITEM STAYS WITH THE SELLER
 *   Listing grants an approval; it does not move the item into escrow. The
 *   seller keeps it, can still use it in-game, and pays no gas to withdraw it
 *   if nobody buys. The cost is that a listing can go stale — the seller may
 *   have sold or transferred the item elsewhere — so ownership and approval are
 *   both re-checked at the moment of sale and the buy reverts rather than
 *   taking payment for something that cannot be delivered.
 *
 * WHAT MAY BE LISTED
 *   Anything either official factory created, because the factory is proof of
 *   provenance and needs no human to maintain it. Admin can additionally allow
 *   a collection the factories did not make, and can block one they did — a
 *   factory collection can still turn out to be a scam, and provenance is not
 *   endorsement. A marketplace that lists anything is a marketplace that lists
 *   scams.
 *
 * ERC-1155 LOTS ARE SOLD WHOLE
 *   A listing of 50 of an item sells as 50, not as 50 chances to buy one.
 *   Partial fills need a listing to survive being half-consumed, which changes
 *   every invariant in here for a convenience nobody has asked for yet. List
 *   twice if you want to sell twice.
 */
contract ArcadeMarketplace is AccessControl, ReentrancyGuard {
    bytes32 public constant ADMIN_ROLE = keccak256("ADMIN_ROLE");

    uint96 public constant BPS = 10_000;
    /// @notice Ceiling on burn + royalty + platform together.
    uint96 public constant MAX_TOTAL_FEE_BPS = 1_000;        // 10%
    /// @notice Where the burn share goes. No key exists for it.
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;

    bytes4 private constant IID_ERC721  = 0x80ac58cd;
    bytes4 private constant IID_ERC1155 = 0xd9b67a26;

    enum Kind { ERC721, ERC1155 }

    struct Listing {
        address seller;
        address collection;
        uint256 tokenId;
        uint256 amount;          // always 1 for ERC-721
        uint256 price;           // total, in wei of native ARCU, for the whole lot
        Kind    kind;
        bool    active;
    }

    mapping(uint256 => Listing) public listings;
    uint256 public nextListingId = 1;

    /// @notice The factories whose output is listable without anyone's say-so.
    IFactoryCollections public nftFactory;
    IFactoryCollections public itemsFactory;

    /// @notice Collections allowed despite not coming from a factory.
    mapping(address => bool) public adminAllowed;
    /// @notice Collections refused despite coming from one. Blocking wins.
    mapping(address => bool) public adminBlocked;

    uint96 public burnBps;
    uint96 public platformBps;
    address public platformRecipient;

    /// @notice Total sent beyond reach across every sale.
    uint256 public totalBurned;

    /// @notice Proceeds that could not be delivered, claimable by their owner.
    mapping(address => uint256) public pending;

    event Listed(uint256 indexed id, address indexed seller, address indexed collection,
                 uint256 tokenId, uint256 amount, uint256 price, Kind kind);
    event Cancelled(uint256 indexed id);
    event Sold(uint256 indexed id, address indexed buyer, uint256 price,
               uint256 burned, uint256 royalty, uint256 platform, uint256 toSeller);
    event FeesSet(uint96 burnBps, uint96 platformBps, address recipient);
    event FactoriesSet(address nftFactory, address itemsFactory);
    event CollectionAllowed(address indexed collection, bool allowed);
    event CollectionBlocked(address indexed collection, bool blocked);
    event PaymentDeferred(address indexed to, uint256 amount);
    event Withdrawn(address indexed to, uint256 amount);

    error ZeroAddress();
    error CollectionNotAllowed();
    error UnsupportedCollection();
    error NotSeller();
    error NotOwner();
    error NotApproved();
    error NotListed();
    error PriceZero();
    error AmountZero();
    error FeesTooHigh(uint256 totalBps);
    error CannotBuyOwnListing();
    error WrongPayment(uint256 sent, uint256 required);
    error NothingPending();
    error WithdrawFailed();

    constructor(
        address admin,
        address platformRecipient_,
        uint96 burnBps_,
        uint96 platformBps_,
        address nftFactory_,
        address itemsFactory_
    ) {
        if (admin == address(0) || platformRecipient_ == address(0)) revert ZeroAddress();
        if (uint256(burnBps_) + platformBps_ > MAX_TOTAL_FEE_BPS) {
            revert FeesTooHigh(uint256(burnBps_) + platformBps_);
        }
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(ADMIN_ROLE, admin);
        burnBps = burnBps_;
        platformBps = platformBps_;
        platformRecipient = platformRecipient_;
        nftFactory = IFactoryCollections(nftFactory_);
        itemsFactory = IFactoryCollections(itemsFactory_);
    }

    // ---------------------------------------------------------------------
    // Configuration
    // ---------------------------------------------------------------------

    function setFees(uint96 burnBps_, uint96 platformBps_, address recipient)
        external onlyRole(ADMIN_ROLE)
    {
        if (recipient == address(0)) revert ZeroAddress();
        if (uint256(burnBps_) + platformBps_ > MAX_TOTAL_FEE_BPS) {
            revert FeesTooHigh(uint256(burnBps_) + platformBps_);
        }
        burnBps = burnBps_;
        platformBps = platformBps_;
        platformRecipient = recipient;
        emit FeesSet(burnBps_, platformBps_, recipient);
    }

    /// @dev Either may be the zero address, which simply means "no factory of
    ///      that kind is trusted" rather than "trust everything".
    function setFactories(address nftFactory_, address itemsFactory_)
        external onlyRole(ADMIN_ROLE)
    {
        nftFactory = IFactoryCollections(nftFactory_);
        itemsFactory = IFactoryCollections(itemsFactory_);
        emit FactoriesSet(nftFactory_, itemsFactory_);
    }

    function setAdminAllowed(address collection, bool allowed) external onlyRole(ADMIN_ROLE) {
        if (collection == address(0)) revert ZeroAddress();
        adminAllowed[collection] = allowed;
        emit CollectionAllowed(collection, allowed);
    }

    function setAdminBlocked(address collection, bool blocked) external onlyRole(ADMIN_ROLE) {
        if (collection == address(0)) revert ZeroAddress();
        adminBlocked[collection] = blocked;
        emit CollectionBlocked(collection, blocked);
    }

    /**
     * @notice Whether a collection may be listed right now.
     * @dev Blocking beats every other source of permission. A factory that has
     *      not been set, or one that does not answer the call, contributes
     *      nothing rather than reverting — a broken factory must not take the
     *      whole marketplace down with it.
     */
    function isListable(address collection) public view returns (bool) {
        if (adminBlocked[collection]) return false;
        if (adminAllowed[collection]) return true;
        return _fromFactory(nftFactory, collection) || _fromFactory(itemsFactory, collection);
    }

    function _fromFactory(IFactoryCollections f, address collection) private view returns (bool) {
        if (address(f) == address(0)) return false;
        try f.isFactoryCollection(collection) returns (bool ok) { return ok; }
        catch { return false; }
    }

    // ---------------------------------------------------------------------
    // Listing
    // ---------------------------------------------------------------------

    /**
     * @param amount Ignored for ERC-721, which is always a single token. For
     *               ERC-1155 it is the size of the lot, sold whole.
     */
    function list(address collection, uint256 tokenId, uint256 amount, uint256 price)
        external nonReentrant returns (uint256 id)
    {
        if (price == 0) revert PriceZero();
        if (!isListable(collection)) revert CollectionNotAllowed();

        Kind kind = _kindOf(collection);
        if (kind == Kind.ERC721) {
            amount = 1;
            _requireOwns721(collection, tokenId, msg.sender);
        } else {
            if (amount == 0) revert AmountZero();
            _requireOwns1155(collection, tokenId, amount, msg.sender);
        }

        id = nextListingId++;
        listings[id] = Listing({
            seller: msg.sender,
            collection: collection,
            tokenId: tokenId,
            amount: amount,
            price: price,
            kind: kind,
            active: true
        });

        emit Listed(id, msg.sender, collection, tokenId, amount, price, kind);
    }

    function cancel(uint256 id) external {
        Listing storage l = listings[id];
        if (!l.active) revert NotListed();
        if (l.seller != msg.sender) revert NotSeller();
        l.active = false;
        emit Cancelled(id);
    }

    function _kindOf(address collection) private view returns (Kind) {
        if (_supports(collection, IID_ERC721)) return Kind.ERC721;
        if (_supports(collection, IID_ERC1155)) return Kind.ERC1155;
        revert UnsupportedCollection();
    }

    function _supports(address c, bytes4 iid) private view returns (bool) {
        try IERC165(c).supportsInterface(iid) returns (bool ok) { return ok; }
        catch { return false; }
    }

    function _requireOwns721(address c, uint256 tokenId, address who) private view {
        if (IERC721(c).ownerOf(tokenId) != who) revert NotOwner();
        if (IERC721(c).getApproved(tokenId) != address(this)
            && !IERC721(c).isApprovedForAll(who, address(this))) revert NotApproved();
    }

    function _requireOwns1155(address c, uint256 tokenId, uint256 amount, address who) private view {
        if (IERC1155(c).balanceOf(who, tokenId) < amount) revert NotOwner();
        if (!IERC1155(c).isApprovedForAll(who, address(this))) revert NotApproved();
    }

    // ---------------------------------------------------------------------
    // Buying
    // ---------------------------------------------------------------------

    /// @notice What a buy would cost and where the money would go.
    function quote(uint256 id)
        external view
        returns (uint256 price, uint256 burned, uint256 royalty, uint256 platform, uint256 toSeller)
    {
        Listing memory l = listings[id];
        if (!l.active) revert NotListed();
        (burned, royalty, platform, toSeller, ) = _split(l.collection, l.tokenId, l.price);
        price = l.price;
    }

    /**
     * @notice Buy a listing outright, paying its exact price in native ARCU.
     * @dev Overpayment reverts rather than refunding. A refund path is one more
     *      native transfer that can fail, on the hot path of every sale, to
     *      rescue a mistake the interface should not let anyone make.
     */
    function buy(uint256 id) external payable nonReentrant {
        Listing storage l = listings[id];
        if (!l.active) revert NotListed();
        if (l.seller == msg.sender) revert CannotBuyOwnListing();
        if (msg.value != l.price) revert WrongPayment(msg.value, l.price);

        // Still saleable? The seller may have moved it, or revoked approval,
        // since the listing was made.
        address seller = l.seller;
        if (l.kind == Kind.ERC721) _requireOwns721(l.collection, l.tokenId, seller);
        else _requireOwns1155(l.collection, l.tokenId, l.amount, seller);

        (
            uint256 burned,
            uint256 royalty,
            uint256 platform,
            uint256 toSeller,
            address royaltyReceiver
        ) = _split(l.collection, l.tokenId, l.price);

        l.active = false;

        // The item moves first here, unlike the ERC-20 sibling. Payment has
        // already arrived with the call, so there is nothing to collect: the
        // only question left is whether delivery succeeds, and if it reverts
        // the whole sale including the money unwinds with it.
        if (l.kind == Kind.ERC721) {
            IERC721(l.collection).safeTransferFrom(seller, msg.sender, l.tokenId);
        } else {
            IERC1155(l.collection).safeTransferFrom(seller, msg.sender, l.tokenId, l.amount, "");
        }

        if (burned > 0) {
            totalBurned += burned;
            _pay(DEAD, burned);
        }
        if (royalty > 0) _pay(royaltyReceiver, royalty);
        if (platform > 0) _pay(platformRecipient, platform);
        _pay(seller, toSeller);

        emit Sold(id, msg.sender, l.price, burned, royalty, platform, toSeller);
    }

    /**
     * @dev Send native coin, and if the recipient will not take it, credit it
     *      instead of reverting. A seller whose wallet is a contract that
     *      rejects plain transfers must not be able to make every sale of their
     *      item fail — and a buyer must not lose an item because of it.
     */
    function _pay(address to, uint256 amount) private {
        (bool ok, ) = payable(to).call{value: amount}("");
        if (!ok) {
            pending[to] += amount;
            emit PaymentDeferred(to, amount);
        }
    }

    /// @notice Claim proceeds that could not be delivered at the time of sale.
    function withdraw() external nonReentrant {
        uint256 amount = pending[msg.sender];
        if (amount == 0) revert NothingPending();
        pending[msg.sender] = 0;
        (bool ok, ) = payable(msg.sender).call{value: amount}("");
        if (!ok) revert WithdrawFailed();
        emit Withdrawn(msg.sender, amount);
    }

    // ---------------------------------------------------------------------
    // Fee split
    // ---------------------------------------------------------------------

    function _split(address collection, uint256 tokenId, uint256 price)
        private view
        returns (
            uint256 burned,
            uint256 royalty,
            uint256 platform,
            uint256 toSeller,
            address royaltyReceiver
        )
    {
        burned = (price * burnBps) / BPS;
        platform = (price * platformBps) / BPS;

        // The collection sets its own royalty. Trust it only as far as the cap
        // allows: a collection asking for 90% would otherwise strip the seller.
        // GameNFT caps itself at 10% as well, but an outside collection allowed
        // by admin is under no such obligation, so the ceiling is enforced here
        // rather than assumed of the collection.
        if (_supports(collection, type(IERC2981).interfaceId)) {
            try IERC2981(collection).royaltyInfo(tokenId, price) returns (address r, uint256 amount) {
                uint256 room = (price * MAX_TOTAL_FEE_BPS) / BPS;
                if (r != address(0) && burned + platform < room) {
                    uint256 allowed = room - burned - platform;
                    royalty = amount > allowed ? allowed : amount;
                    // Taken from the SAME call that produced `amount`. Asking a
                    // second time would let a collection answer differently and
                    // be paid at an address this cap was never checked against.
                    royaltyReceiver = r;
                }
            } catch {
                royalty = 0;
            }
        }
        toSeller = price - burned - royalty - platform;
    }

    // ---------------------------------------------------------------------
    // Reading
    // ---------------------------------------------------------------------

    /**
     * @notice Active listings, newest id last, for an interface that has no
     *         indexer behind it.
     * @dev Scans a range of ids rather than keeping a packed array, because
     *      keeping one would make every cancel cost an array rewrite to save a
     *      view call nobody pays gas for.
     */
    function activeListings(uint256 offset, uint256 limit)
        external view returns (uint256[] memory ids, Listing[] memory found)
    {
        uint256 last = nextListingId;
        if (offset < 1) offset = 1;
        if (offset >= last) return (new uint256[](0), new Listing[](0));

        uint256 end = offset + limit;
        if (end > last) end = last;

        uint256 n;
        for (uint256 i = offset; i < end; i++) if (listings[i].active) n++;

        ids = new uint256[](n);
        found = new Listing[](n);
        uint256 k;
        for (uint256 i = offset; i < end; i++) {
            if (!listings[i].active) continue;
            ids[k] = i;
            found[k] = listings[i];
            k++;
        }
    }

    /// @notice Whether a listing would go through right now, without trying it.
    function isFillable(uint256 id) external view returns (bool) {
        Listing memory l = listings[id];
        if (!l.active) return false;
        if (adminBlocked[l.collection]) return false;
        if (l.kind == Kind.ERC721) {
            try IERC721(l.collection).ownerOf(l.tokenId) returns (address o) {
                if (o != l.seller) return false;
            } catch { return false; }
            if (IERC721(l.collection).getApproved(l.tokenId) == address(this)) return true;
            return IERC721(l.collection).isApprovedForAll(l.seller, address(this));
        }
        if (IERC1155(l.collection).balanceOf(l.seller, l.tokenId) < l.amount) return false;
        return IERC1155(l.collection).isApprovedForAll(l.seller, address(this));
    }
}
