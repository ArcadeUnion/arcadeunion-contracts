// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {IERC2981} from "@openzeppelin/contracts/interfaces/IERC2981.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/**
 * @title ArcadeUnionMarketplace
 * @notice Fixed-price sales of game items, settled in an ERC-20, with part of
 *         every sale burnt.
 *
 * WHY THE PAYMENT TOKEN IS STORED PER LISTING
 *   The intended settlement token is ARCU, but only once its pool has enough
 *   depth that routing trades through it does not move the price against the
 *   buyer. Until then the marketplace may settle in something else.
 *
 *   That switch must never reach a listing already standing. A seller who
 *   listed at 5,000 of one token has not agreed to be paid 5,000 of another, so
 *   each listing records its own token at the moment it is created and keeps it
 *   for life. Changing the default affects new listings and nothing else.
 *
 * THE FEE STACK, AND WHY IT IS CAPPED
 *   Three cuts come out of a sale: a burn, the creator's royalty (read from the
 *   collection through ERC-2981, so the studio sets its own), and a platform
 *   fee. They compete for the same room. Past roughly a tenth of the sale price
 *   trades move to private deals, and a fee nobody pays raises nothing — so the
 *   total is capped in the contract rather than left to good intentions.
 *
 * WHAT THE BURN IS AND IS NOT
 *   It permanently destroys tokens, and against a tapering emission it matters
 *   more each year. It is not, at any plausible early volume, enough to make the
 *   token deflationary — that would take several times the supply cap changing
 *   hands annually. Built as a long-run sink, not advertised as supply control.
 */
contract ArcadeUnionMarketplace is AccessControl, ReentrancyGuard {
    using SafeERC20 for IERC20;

    bytes32 public constant ADMIN_ROLE = keccak256("ADMIN_ROLE");

    uint96 public constant BPS = 10_000;
    /// @notice Ceiling on burn + royalty + platform together.
    uint96 public constant MAX_TOTAL_FEE_BPS = 1_000;        // 10%
    /// @notice Where tokens go if a payment token cannot actually be burnt.
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;

    struct Listing {
        address seller;
        address collection;
        uint256 tokenId;
        IERC20  payToken;        // fixed at listing time, never re-read from config
        uint256 price;
        bool    active;
    }

    mapping(uint256 => Listing) public listings;
    uint256 public nextListingId = 1;

    /// @notice Collections allowed to be listed. A marketplace that lists
    ///         anything is a marketplace that lists scams.
    mapping(address => bool) public allowedCollection;

    /// @notice Token NEW listings settle in.
    IERC20 public defaultPayToken;
    uint96 public burnBps;
    uint96 public platformBps;
    address public platformRecipient;

    /// @notice Total burnt across every sale, so the claim can be checked.
    uint256 public totalBurned;

    event Listed(uint256 indexed id, address indexed seller, address indexed collection,
                 uint256 tokenId, address payToken, uint256 price);
    event Cancelled(uint256 indexed id);
    event Sold(uint256 indexed id, address indexed buyer, uint256 price,
               uint256 burned, uint256 royalty, uint256 platform, uint256 toSeller);
    event DefaultPayTokenSet(address token);
    event FeesSet(uint96 burnBps, uint96 platformBps, address recipient);
    event CollectionAllowed(address indexed collection, bool allowed);

    error ZeroAddress();
    error NoPayTokenSet();
    error CollectionNotAllowed();
    error NotSeller();
    error NotOwner();
    error NotListed();
    error PriceZero();
    error FeesTooHigh(uint256 totalBps);
    error CannotBuyOwnListing();

    constructor(address admin, address platformRecipient_, uint96 burnBps_, uint96 platformBps_) {
        if (admin == address(0) || platformRecipient_ == address(0)) revert ZeroAddress();
        if (uint256(burnBps_) + platformBps_ > MAX_TOTAL_FEE_BPS) {
            revert FeesTooHigh(uint256(burnBps_) + platformBps_);
        }
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(ADMIN_ROLE, admin);
        burnBps = burnBps_;
        platformBps = platformBps_;
        platformRecipient = platformRecipient_;
    }

    // ---------------------------------------------------------------------
    // Configuration
    // ---------------------------------------------------------------------

    /// @dev Affects listings created AFTER this call. Standing listings keep
    ///      the token their seller agreed to.
    function setDefaultPayToken(IERC20 token) external onlyRole(ADMIN_ROLE) {
        if (address(token) == address(0)) revert ZeroAddress();
        defaultPayToken = token;
        emit DefaultPayTokenSet(address(token));
    }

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

    function setCollectionAllowed(address collection, bool allowed) external onlyRole(ADMIN_ROLE) {
        if (collection == address(0)) revert ZeroAddress();
        allowedCollection[collection] = allowed;
        emit CollectionAllowed(collection, allowed);
    }

    // ---------------------------------------------------------------------
    // Listing
    // ---------------------------------------------------------------------

    function list(address collection, uint256 tokenId, uint256 price)
        external nonReentrant returns (uint256 id)
    {
        if (!allowedCollection[collection]) revert CollectionNotAllowed();
        if (price == 0) revert PriceZero();
        if (address(defaultPayToken) == address(0)) revert NoPayTokenSet();
        if (IERC721(collection).ownerOf(tokenId) != msg.sender) revert NotOwner();

        id = nextListingId++;
        listings[id] = Listing({
            seller: msg.sender, collection: collection, tokenId: tokenId,
            payToken: defaultPayToken, price: price, active: true
        });
        emit Listed(id, msg.sender, collection, tokenId, address(defaultPayToken), price);
    }

    function cancel(uint256 id) external {
        Listing storage l = listings[id];
        if (!l.active) revert NotListed();
        if (l.seller != msg.sender) revert NotSeller();
        l.active = false;
        emit Cancelled(id);
    }

    // ---------------------------------------------------------------------
    // Buying
    // ---------------------------------------------------------------------

    /// @notice What a sale at `price` would pay out. Shown before buying, so a
    ///         seller sees the split rather than discovering it afterwards.
    function quote(uint256 id)
        public view
        returns (uint256 burned, uint256 royalty, uint256 platform, uint256 toSeller)
    {
        Listing storage l = listings[id];
        if (!l.active) revert NotListed();
        (burned, royalty, platform, toSeller, ) = _split(l.collection, l.tokenId, l.price);
    }

    function buy(uint256 id) external nonReentrant {
        Listing storage l = listings[id];
        if (!l.active) revert NotListed();
        if (l.seller == msg.sender) revert CannotBuyOwnListing();
        // The seller may have sold or transferred it elsewhere since listing.
        if (IERC721(l.collection).ownerOf(l.tokenId) != l.seller) revert NotOwner();

        (
            uint256 burned,
            uint256 royalty,
            uint256 platform,
            uint256 toSeller,
            address royaltyReceiver
        ) = _split(l.collection, l.tokenId, l.price);

        l.active = false;
        IERC20 pay = l.payToken;

        // Money first, item second — the item moves only once payment is settled.
        pay.safeTransferFrom(msg.sender, address(this), l.price);

        if (burned > 0) _burn(pay, burned);
        if (royalty > 0) pay.safeTransfer(royaltyReceiver, royalty);
        if (platform > 0) pay.safeTransfer(platformRecipient, platform);
        pay.safeTransfer(l.seller, toSeller);

        IERC721(l.collection).safeTransferFrom(l.seller, msg.sender, l.tokenId);

        emit Sold(id, msg.sender, l.price, burned, royalty, platform, toSeller);
    }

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
        //  `try` rather than a bare call: a collection whose royaltyInfo reverts
        //  must not make every sale of its items impossible. Matches the native
        //  sibling, which had this guard while this one did not.
        if (IERC165(collection).supportsInterface(type(IERC2981).interfaceId)) {
            try IERC2981(collection).royaltyInfo(tokenId, price) returns (address r, uint256 amount) {
                uint256 room = (price * MAX_TOTAL_FEE_BPS) / BPS;
                if (r != address(0) && burned + platform < room) {
                    uint256 allowed = room - burned - platform;
                    royalty = amount > allowed ? allowed : amount;
                    royaltyReceiver = r;
                }
            } catch {
                royalty = 0;
            }
        }
        toSeller = price - burned - royalty - platform;
    }

    /**
     * @dev Burn if the token supports it, otherwise send beyond reach.
     *      ARCU is ERC20Burnable so the first branch is the live one; the
     *      fallback exists so a non-burnable settlement token degrades to
     *      something honest rather than reverting every sale.
     */
    function _burn(IERC20 token, uint256 amount) private {
        try ERC20Burnable(address(token)).burn(amount) {
            totalBurned += amount;
        } catch {
            token.safeTransfer(DEAD, amount);
            totalBurned += amount;
        }
    }
}
