// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC1155} from "@openzeppelin/contracts/token/ERC1155/ERC1155.sol";
import {ERC1155Supply} from "@openzeppelin/contracts/token/ERC1155/extensions/ERC1155Supply.sol";
import {ERC1155Burnable} from "@openzeppelin/contracts/token/ERC1155/extensions/ERC1155Burnable.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/**
 * @title GameItems1155
 * @notice Stackable game items for one game — the things a player owns many of.
 *
 *     1 = Basic Car      2 = Turbo
 *     3 = Racing Helmet  4 = Legendary Car
 *
 * NAMED `GameItems1155` TO AVOID A COLLISION. This project already has a
 * `GameItems.sol`: a bespoke ERC-721 for Arcade Union's own titles, with forging,
 * provenance and Merkle claims against leaderboard results. That is a first-party
 * game system. This is the generic ERC-1155 an outside developer gets from the
 * factory. They are different things and should not share a name.
 *
 * WHY ERC-1155 RATHER THAN MORE ERC-721s
 * A player holding 400 wood, 12 potions and one legendary sword is three token
 * ids and three balances, not 413 NFTs. Batch transfers move a whole inventory
 * in one transaction.
 *
 * WHAT THE OWNER CAN AND CANNOT DO
 * The owner is the game server. It may mint items players earn, and it may
 * define a cap for an item. It CANNOT:
 *   - raise a cap once set. `setItemCap` refuses to change an existing one.
 *   - take, move or destroy a player's items. Only a holder can burn their own.
 *   - rewrite metadata after `freezeMetadata()`.
 *   - change the code. There is no proxy.
 *
 * CAPS ARE OPTIONAL AND ONE-WAY
 * Most items should be uncapped — you want unlimited wood. A "Legendary Car"
 * should not be. `setItemCap` can be called once per id and never changed, and
 * refuses a cap below what already exists, so it cannot be used to strand
 * holders or to quietly inflate a scarce item later.
 */
contract GameItems1155 is ERC1155, ERC1155Supply, ERC1155Burnable, Ownable {
    /// @notice Collection name. ERC-1155 has no `name()` in the standard, but
    ///         every wallet and marketplace looks for one anyway.
    string public name;
    /// @notice The game this belongs to. Informational.
    string public gameName;

    /// @notice Max supply per item id. 0 means uncapped, which is the default.
    mapping(uint256 => uint256) public itemCap;

    bool public metadataFrozen;

    error ZeroAddress();
    error ZeroAmount();
    error CapAlreadySet(uint256 id, uint256 existing);
    error CapBelowSupply(uint256 id, uint256 cap, uint256 supply);
    error CapExceeded(uint256 id, uint256 requested, uint256 remaining);
    error MetadataIsFrozen();
    error LengthMismatch();

    event URISet(string uri);
    event MetadataFrozen();
    event ItemCapSet(uint256 indexed id, uint256 cap);

    constructor(
        string memory name_,
        string memory uri_,
        address owner_,
        string memory gameName_
    ) ERC1155(uri_) Ownable(owner_) {
        if (owner_ == address(0)) revert ZeroAddress();
        name = name_;
        gameName = gameName_;
    }

    // --- minting -------------------------------------------------------------

    function mint(address to, uint256 id, uint256 amount) external onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        _checkCap(id, amount);
        _mint(to, id, amount, "");
    }

    /// @notice Mint several item types to one player at once.
    function mintBatch(address to, uint256[] calldata ids, uint256[] calldata amounts)
        external onlyOwner
    {
        if (to == address(0)) revert ZeroAddress();
        if (ids.length != amounts.length) revert LengthMismatch();
        if (ids.length == 0) revert ZeroAmount();
        for (uint256 i = 0; i < ids.length; ++i) {
            if (amounts[i] == 0) revert ZeroAmount();
            _checkCap(ids[i], amounts[i]);
        }
        _mintBatch(to, ids, amounts, "");
    }

    /// @dev Caps are checked against the CURRENT supply, so burns free the slot
    ///      back up. A capped item is "how many may exist at once", which is what
    ///      a consumable needs — otherwise crafting would permanently eat the cap.
    function _checkCap(uint256 id, uint256 amount) private view {
        uint256 cap = itemCap[id];
        if (cap == 0) return;                       // uncapped
        uint256 supply = totalSupply(id);
        if (supply + amount > cap) revert CapExceeded(id, amount, cap - supply);
    }

    // --- caps ---------------------------------------------------------------

    /**
     * @notice Cap an item's supply. Once per id, and never changed afterwards.
     * @dev Refuses a cap below current supply — that would strand existing
     *      holders in a collection whose own numbers do not add up.
     */
    function setItemCap(uint256 id, uint256 cap) external onlyOwner {
        if (cap == 0) revert ZeroAmount();
        uint256 existing = itemCap[id];
        if (existing != 0) revert CapAlreadySet(id, existing);
        uint256 supply = totalSupply(id);
        if (cap < supply) revert CapBelowSupply(id, cap, supply);
        itemCap[id] = cap;
        emit ItemCapSet(id, cap);
    }

    // --- metadata -----------------------------------------------------------

    function setURI(string calldata uri_) external onlyOwner {
        if (metadataFrozen) revert MetadataIsFrozen();
        _setURI(uri_);
        emit URISet(uri_);
    }

    /// @notice Make metadata permanent. One way only.
    function freezeMetadata() external onlyOwner {
        metadataFrozen = true;
        emit MetadataFrozen();
    }

    // --- required override --------------------------------------------------

    function _update(address from, address to, uint256[] memory ids, uint256[] memory values)
        internal override(ERC1155, ERC1155Supply)
    {
        super._update(from, to, ids, values);
    }
}
