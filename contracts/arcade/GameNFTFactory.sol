// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {GameNFT} from "./GameNFT.sol";

/**
 * @title GameNFTFactory
 * @notice Deploys GameNFT collections and records them for discovery.
 *
 * Same rules as GameTokenFactory: permissionless, no fee, and `isFactoryCollection`
 * records PROVENANCE rather than endorsement. Anyone may deploy; whether Arcade
 * Union vouches for a collection is a separate question answered by a separate
 * registry.
 *
 * The factory keeps no power over what it deploys. Ownership of each collection
 * goes to the address the caller nominates, at construction, and this contract
 * never holds it.
 */
contract GameNFTFactory {
    address[] public allCollections;
    mapping(address => bool) public isFactoryCollection;
    mapping(address => address[]) private _byCreator;

    event GameNFTCreated(
        address indexed collection,
        address indexed creator,
        address indexed owner,
        string name,
        string symbol,
        uint256 maxSupply,
        string gameName
    );

    /// @dev Separate from GameNFTCreated rather than two more fields on it:
    ///      createCollection already carries enough arguments that one more
    ///      pair on that emit puts the compiler over its stack limit.
    event GameNFTRoyalty(address indexed collection, address receiver, uint96 bps);

    error ZeroAddress();
    error ZeroSupply();
    error EmptyName();

    /**
     * @notice Create a collection for a game.
     * @param royalty Who is paid on resale and how much, in basis points,
     *        capped at 10%. `{receiver: 0x0, bps: 0}` means no royalty.
     *
     * @dev The royalty arrives as a struct rather than two more arguments
     *      because eight flat parameters plus the emit puts solc over its stack
     *      limit. A calldata struct is one slot, and the pair belongs together
     *      anyway: a receiver without a rate, or a rate without a receiver, is
     *      never a thing anyone means.
     */
    function createCollection(
        string calldata name_,
        string calldata symbol_,
        string calldata baseURI_,
        uint256 maxSupply_,
        address owner_,
        string calldata gameName_,
        GameNFT.Royalty calldata royalty
    ) external returns (address collection) {
        if (owner_ == address(0)) revert ZeroAddress();
        if (maxSupply_ == 0) revert ZeroSupply();
        if (bytes(name_).length == 0 || bytes(symbol_).length == 0) revert EmptyName();

        collection = address(new GameNFT(name_, symbol_, baseURI_, maxSupply_, owner_,
                                         gameName_, royalty));

        emit GameNFTRoyalty(collection, royalty.bps == 0 ? address(0) : royalty.receiver, royalty.bps);
        _record(collection, owner_, name_, symbol_, maxSupply_, gameName_);
    }

    /**
     * @dev The bookkeeping and the creation event, in their own frame.
     *      createCollection has enough arguments alive at once that doing this
     *      inline is one stack slot past what solc will compile; a separate
     *      frame sees six values instead of eight.
     */
    function _record(
        address collection,
        address owner_,
        string calldata name_,
        string calldata symbol_,
        uint256 maxSupply_,
        string calldata gameName_
    ) private {
        allCollections.push(collection);
        isFactoryCollection[collection] = true;
        _byCreator[msg.sender].push(collection);

        emit GameNFTCreated(collection, msg.sender, owner_, name_, symbol_, maxSupply_, gameName_);
    }

    function collectionCount() external view returns (uint256) {
        return allCollections.length;
    }

    function collectionsByCreator(address creator) external view returns (address[] memory) {
        return _byCreator[creator];
    }

    /// @dev Paged: `allCollections` grows without bound and returning it whole
    ///      would eventually exceed the RPC response limit. Past the end returns
    ///      an empty page rather than reverting.
    function collectionsPaged(uint256 offset, uint256 limit)
        external view returns (address[] memory page)
    {
        uint256 total = allCollections.length;
        if (offset >= total) return new address[](0);
        uint256 end = offset + limit;
        if (end > total) end = total;
        page = new address[](end - offset);
        for (uint256 i = offset; i < end; ++i) page[i - offset] = allCollections[i];
    }
}
