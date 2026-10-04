// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";

/**
 * @title FounderNodeLicence
 * @notice The right to operate one reward-eligible ArcadeUnion node.
 *
 * A licence is NOT a share and pays nothing by itself. Rewards depend entirely on
 * the node actually running and qualifying; that accounting happens off-chain and
 * is settled by the RewardDistributor.
 *
 * Supply is split into three pools that cannot borrow from each other:
 *
 *   SALE_SUPPLY     11,500  minted only by LicenceSale (MINTER_ROLE)
 *   RESERVED_SUPPLY    500  minted only by admin, for prizes and the disclosed
 *                           10-licence founder allocation
 *   GIVEAWAY_SUPPLY    500  minted only by GIVEAWAY_MINTER_ROLE, one per wallet,
 *                           to operators of existing node networks
 *   ------------------------
 *   MAX_SUPPLY      12,500  hard cap
 *
 * The reserve was 2,000 and was cut to 500 before any deployment. The 1,500 moved
 * across sit at the top of the price ladder, so they are the dearest licences on
 * it. The trade is that the reserve becomes a budget rather than a cushion: after
 * the founder's 10, prizes, partner allocations and goodwill, very little is left,
 * and a referral programme can no longer be paid out of it in licences.
 *
 * Keeping them separate is the point: a bug or a compromised sale contract cannot
 * eat into the reserve, and the admin cannot quietly mint into the sale allocation.
 *
 * WHY THE GIVEAWAY IS A THIRD POOL AND NOT A BIGGER RESERVE
 * The reserve is already a budget rather than a cushion, so an operator giveaway
 * taken from it would compete with prizes and nobody outside could tell which
 * consumed what. A separate pool is two published numbers instead of one that
 * cannot be decomposed. Taking the 500 from SALE_SUPPLY instead was rejected for
 * a different reason: those are the dearest rungs on the ladder, and withdrawing
 * 500 of them to issue perhaps fifty is a poor trade.
 *
 * MAX_SUPPLY RISES RATHER THAN THE POOLS BEING REBALANCED. That is only safe
 * because the licence cap no longer divides any payout: stage 1 splits the pool
 * between nodes observed reachable, and the s20 rule pays for storage proved and
 * bytes delivered. Under the superseded `emission x counted / cap` rule this
 * change would have cut every licence's accrual. If a future rule reintroduces a
 * cap divisor, revisit this.
 *
 * ONE PER WALLET, STRUCTURALLY
 * mintGiveaway takes no quantity. A quantity parameter guarded by a check is a
 * check somebody can get wrong; no parameter cannot be. `giveawayClaimed` is
 * never cleared, so one per wallet means one ever, not one at a time — a
 * recipient who transfers their licence away once transfers open cannot claim a
 * second.
 *
 * TRANSFERS ARE LOCKED UNTIL THE SALE SELLS OUT
 * A licence cannot move between wallets until all 11,500 sale licences are gone.
 * The price ladder rises, so without this an early buyer can undercut the current
 * tier on a secondary market and cannibalise the sale that funds the network.
 *
 * Three properties make the lock safe rather than a trap:
 *
 *   MINTING IS NEVER BLOCKED. Only wallet-to-wallet moves are gated. Gating the
 *   mint would lock the sale itself, which is the usual way this pattern ships
 *   broken.
 *
 *   IT OPENS BY ITSELF. transfersOpen() is derived from saleMinted, so the lock
 *   lifts the instant the last sale licence is minted. Nobody has to trust an
 *   admin to flip a switch on time, and there is no window where the sale is
 *   finished but holders are still stuck.
 *
 *   OPENING IS ONE-WAY. openTransfers() exists because a sale that stalls short
 *   of 11,500 would otherwise soulbind every licence permanently. It can only
 *   ever open. An admin who could re-lock could strand holders at will, and that
 *   is a power this contract should not have.
 *
 * The cost is real and falls on the buyer: until the sale completes there is no
 * exit, no moving a licence to a hardware wallet, and no recovery from a
 * compromised one. That belongs in the sale copy, not just in this comment.
 *
 * DELIBERATELY NOT ERC721Enumerable. The enumerable extension maintains on-chain
 * owner and global token index arrays, which cost roughly 116,000 gas per mint
 * against about 50,000 for a plain ERC-721 — on a 50-licence purchase that is the
 * difference between ~5.9M and ~2.9M gas. The only thing this contract actually
 * needed from it was totalSupply(), which is two counters we already keep.
 *
 * The trade-off: tokenOfOwnerByIndex() and tokenByIndex() are gone. Wallets,
 * marketplaces and the transparency page all build ownership from Transfer events
 * rather than those calls, so nothing real is lost.
 */
contract FounderNodeLicence is ERC721, AccessControl {
    bytes32 public constant MINTER_ROLE = keccak256("MINTER_ROLE");
    /// @notice Mints the giveaway pool and nothing else. Separate from the admin
    ///         because the airdrop is run by a script, and the key a script holds
    ///         should not also be able to mint the reserve or grant roles.
    bytes32 public constant GIVEAWAY_MINTER_ROLE = keccak256("GIVEAWAY_MINTER_ROLE");

    uint256 public constant MAX_SUPPLY = 12_500;
    uint256 public constant SALE_SUPPLY = 11_500;
    uint256 public constant RESERVED_SUPPLY = 500;
    uint256 public constant GIVEAWAY_SUPPLY = 500;

    /// @notice Licences minted through the sale. Never exceeds SALE_SUPPLY.
    uint256 public saleMinted;
    /// @notice Licences minted from the reserve. Never exceeds RESERVED_SUPPLY.
    uint256 public reservedMinted;
    /// @notice Licences minted from the giveaway. Never exceeds GIVEAWAY_SUPPLY.
    uint256 public giveawayMinted;

    /// @notice Whether this wallet has ever taken a giveaway licence. Never
    ///         cleared, so a transfer out does not free up a second claim.
    mapping(address => bool) public giveawayClaimed;

    uint256 private _nextId = 1;
    string private _base;

    /// @dev Set only by openTransfers(), and only ever from false to true.
    bool private _opened;

    error ZeroAddress();
    error ZeroQuantity();
    error SaleSupplyExhausted(uint256 requested, uint256 remaining);
    error ReserveExhausted(uint256 requested, uint256 remaining);
    error GiveawayExhausted(uint256 requested, uint256 remaining);
    error AlreadyClaimed(address wallet);
    error TransfersLocked();
    error TransfersAlreadyOpen();

    event BaseURIUpdated(string uri);
    event GiveawayClaimed(address indexed to, uint256 tokenId);
    event TransfersOpened(bool bySellout);

    constructor(address admin, string memory baseURI_)
        ERC721("ArcadeUnion Founder Node Licence", "AUNODE")
    {
        if (admin == address(0)) revert ZeroAddress();
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _base = baseURI_;
    }

    /// @notice Mint sale licences. Only the LicenceSale contract may call this.
    function mintSale(address to, uint256 qty) external onlyRole(MINTER_ROLE) {
        if (to == address(0)) revert ZeroAddress();
        if (qty == 0) revert ZeroQuantity();
        uint256 remaining = SALE_SUPPLY - saleMinted;
        if (qty > remaining) revert SaleSupplyExhausted(qty, remaining);

        saleMinted += qty;
        _mintBatch(to, qty);
        // transfersOpen() is derived, so the unlock has no state change of its
        // own. Announce it anyway: an indexer or a UI should not have to poll a
        // view to notice the moment the lock lifted.
        if (saleMinted == SALE_SUPPLY) emit TransfersOpened(true);
    }

    /// @notice Mint from the reserved pool. Admin only, for prizes, giveaways and
    ///         the disclosed founder allocation.
    function mintReserved(address to, uint256 qty) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (to == address(0)) revert ZeroAddress();
        if (qty == 0) revert ZeroQuantity();
        uint256 remaining = RESERVED_SUPPLY - reservedMinted;
        if (qty > remaining) revert ReserveExhausted(qty, remaining);

        reservedMinted += qty;
        _mintBatch(to, qty);
    }

    /**
     * @notice Mint one giveaway licence to a wallet that has not had one.
     * @dev No quantity parameter by design — see the header.
     */
    function mintGiveaway(address to) external onlyRole(GIVEAWAY_MINTER_ROLE) {
        uint256 remaining = GIVEAWAY_SUPPLY - giveawayMinted;
        if (remaining == 0) revert GiveawayExhausted(1, 0);
        _mintOneGiveaway(to);
    }

    /**
     * @notice Mint one giveaway licence to each of many wallets.
     * @dev A wallet that has already claimed REVERTS the whole batch rather than
     *      being skipped. An airdrop script run twice by accident must fail
     *      loudly and mint nothing: a batch that silently skipped duplicates
     *      would succeed, and the receipt could not be told apart from one that
     *      did the work. Filter with `giveawayClaimed` before sending.
     *
     *      Supply is checked once up front so an over-long list costs nothing
     *      beyond the revert.
     */
    function mintGiveawayBatch(address[] calldata to) external onlyRole(GIVEAWAY_MINTER_ROLE) {
        uint256 n = to.length;
        if (n == 0) revert ZeroQuantity();
        uint256 remaining = GIVEAWAY_SUPPLY - giveawayMinted;
        if (n > remaining) revert GiveawayExhausted(n, remaining);

        for (uint256 i = 0; i < n; ++i) {
            _mintOneGiveaway(to[i]);
        }
    }

    function _mintOneGiveaway(address to) private {
        if (to == address(0)) revert ZeroAddress();
        if (giveawayClaimed[to]) revert AlreadyClaimed(to);

        giveawayClaimed[to] = true;
        giveawayMinted += 1;
        uint256 id = _nextId;
        _mintBatch(to, 1);
        emit GiveawayClaimed(to, id);
    }

    function _mintBatch(address to, uint256 qty) private {
        uint256 id = _nextId;
        for (uint256 i = 0; i < qty; ++i) {
            _safeMint(to, id + i);
        }
        _nextId = id + qty;
    }

    /// @notice Total licences minted, from both pools. Replaces the enumerable
    ///         extension's version at a fraction of the gas.
    function totalSupply() public view returns (uint256) {
        return saleMinted + reservedMinted + giveawayMinted;
    }

    /// @notice Licences still available through the sale.
    function saleRemaining() external view returns (uint256) {
        return SALE_SUPPLY - saleMinted;
    }

    /// @notice Licences still available from the reserve.
    function reserveRemaining() external view returns (uint256) {
        return RESERVED_SUPPLY - reservedMinted;
    }

    /// @notice Licences still available from the giveaway pool.
    function giveawayRemaining() external view returns (uint256) {
        return GIVEAWAY_SUPPLY - giveawayMinted;
    }

    // --- transfer lock ------------------------------------------------------

    /// @notice Whether licences may move between wallets yet. True once every
    ///         sale licence has been minted, or once an admin has opened them
    ///         early. Never returns to false.
    function transfersOpen() public view returns (bool) {
        return _opened || saleMinted == SALE_SUPPLY;
    }

    /**
     * @notice Open transfers before the sale has sold out.
     * @dev The escape hatch for a sale that stalls: without it, a sale that ends
     *      at 9,000 would leave every licence permanently non-transferable. One
     *      way only — there is no close.
     */
    function openTransfers() external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (transfersOpen()) revert TransfersAlreadyOpen();
        _opened = true;
        emit TransfersOpened(false);
    }

    /**
     * @dev Mints (from == 0) and burns (to == 0) are always allowed; only a move
     *      between two wallets is gated. Approvals are deliberately left alone —
     *      an approval that cannot yet be acted on costs nothing, and blocking
     *      them would break wallets that pre-approve.
     */
    function _update(address to, uint256 tokenId, address auth)
        internal override returns (address)
    {
        address from = _ownerOf(tokenId);
        if (from != address(0) && to != address(0) && !transfersOpen()) revert TransfersLocked();
        return super._update(to, tokenId, auth);
    }

    function setBaseURI(string calldata uri) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _base = uri;
        emit BaseURIUpdated(uri);
    }

    function _baseURI() internal view override returns (string memory) {
        return _base;
    }

    // --- required override --------------------------------------------------

    function supportsInterface(bytes4 interfaceId)
        public view override(ERC721, AccessControl) returns (bool)
    {
        return super.supportsInterface(interfaceId);
    }
}
