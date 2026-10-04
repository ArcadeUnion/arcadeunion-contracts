// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {GameItems1155} from "./GameItems1155.sol";

/**
 * @title GameItemsFactory
 * @notice Deploys GameItems1155 collections and records them for discovery.
 *
 * Same rules as the other two factories: permissionless, no fee, and
 * `isFactoryCollection` is PROVENANCE, not endorsement. The factory holds no
 * power over what it deploys — ownership goes to the nominated address at
 * construction.
 */
contract GameItemsFactory {
    address[] public allCollections;
    mapping(address => bool) public isFactoryCollection;
    mapping(address => address[]) private _byCreator;

    event GameItemsCreated(
        address indexed collection,
        address indexed creator,
        address indexed owner,
        string name,
        string uri,
        string gameName
    );

    error ZeroAddress();
    error EmptyName();

    function createCollection(
        string calldata name_,
        string calldata uri_,
        address owner_,
        string calldata gameName_
    ) external returns (address collection) {
        if (owner_ == address(0)) revert ZeroAddress();
        if (bytes(name_).length == 0) revert EmptyName();

        collection = address(new GameItems1155(name_, uri_, owner_, gameName_));

        allCollections.push(collection);
        isFactoryCollection[collection] = true;
        _byCreator[msg.sender].push(collection);

        emit GameItemsCreated(collection, msg.sender, owner_, name_, uri_, gameName_);
    }

    function collectionCount() external view returns (uint256) {
        return allCollections.length;
    }

    function collectionsByCreator(address creator) external view returns (address[] memory) {
        return _byCreator[creator];
    }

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
