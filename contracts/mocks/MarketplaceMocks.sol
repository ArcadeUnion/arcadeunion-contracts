// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {ERC2981} from "@openzeppelin/contracts/token/common/ERC2981.sol";

/**
 * Mocks for ArcadeMarketplace's tests. Each one exists to reach a branch the
 * real contracts cannot: the factory collections carry no royalty interface,
 * and no honest wallet refuses money.
 */

/// @dev An ERC-721 that DOES implement ERC-2981, which the factory's GameNFT
///      does not. Royalty is settable per test so the cap can be pushed at.
contract RoyaltyNFT is ERC721, ERC2981 {
    uint256 private _next = 1;

    constructor(address royaltyTo, uint96 feeBps) ERC721("Royalty Racers", "RR") {
        _setDefaultRoyalty(royaltyTo, feeBps);
    }

    function mint(address to) external returns (uint256 id) {
        id = _next++;
        _safeMint(to, id);
    }

    function setRoyalty(address to, uint96 feeBps) external {
        _setDefaultRoyalty(to, feeBps);
    }

    function supportsInterface(bytes4 iid) public view override(ERC721, ERC2981) returns (bool) {
        return super.supportsInterface(iid);
    }
}

/// @dev Claims ERC-2981 but reverts when asked for the numbers. The split must
///      survive a collection that lies about what it supports.
contract BadRoyaltyNFT is ERC721 {
    uint256 private _next = 1;

    constructor() ERC721("Bad Royalty", "BAD") {}

    function mint(address to) external returns (uint256 id) {
        id = _next++;
        _safeMint(to, id);
    }

    function royaltyInfo(uint256, uint256) external pure returns (address, uint256) {
        revert("no royalty for you");
    }

    function supportsInterface(bytes4 iid) public view override returns (bool) {
        if (iid == 0x2a55205a) return true;      // IERC2981
        return super.supportsInterface(iid);
    }
}

/// @dev Claims ERC-2981 and asks for a real royalty, but names address(0) as the
///      recipient. A marketplace that does not check will try to pay the zero
///      address, which most ERC-20s reject — bricking every sale of the item.
contract ZeroReceiverRoyaltyNFT is ERC721 {
    uint256 private _next = 1;

    constructor() ERC721("Zero Receiver", "ZERO") {}

    function mint(address to) external returns (uint256 id) {
        id = _next++;
        _safeMint(to, id);
    }

    function royaltyInfo(uint256, uint256 price) external pure returns (address, uint256) {
        return (address(0), price / 10);
    }

    function supportsInterface(bytes4 iid) public view override returns (bool) {
        if (iid == 0x2a55205a) return true;      // IERC2981
        return super.supportsInterface(iid);
    }
}

/// @dev Neither ERC-721 nor ERC-1155. Listing it must be refused.
contract NotACollection {
    function hello() external pure returns (uint256) { return 1; }
}

/// @dev A factory lookup that reverts, to prove one broken factory cannot take
///      the marketplace down with it.
contract ExplodingFactory {
    function isFactoryCollection(address) external pure returns (bool) {
        revert("factory is on fire");
    }
}

/// @dev Holds an NFT but refuses native coin, so its proceeds must be deferred
///      rather than reverting the sale.
contract RejectsPayment {
    function approveAll(address collection, address operator) external {
        (bool ok, ) = collection.call(
            abi.encodeWithSignature("setApprovalForAll(address,bool)", operator, true)
        );
        require(ok, "approve failed");
    }

    function listOn(address marketplace, address collection, uint256 tokenId, uint256 price)
        external returns (uint256 id)
    {
        (bool ok, bytes memory out) = marketplace.call(
            abi.encodeWithSignature("list(address,uint256,uint256,uint256)",
                                    collection, tokenId, uint256(1), price)
        );
        require(ok, "list failed");
        id = abi.decode(out, (uint256));
    }

    function withdrawFrom(address marketplace) external {
        (bool ok, ) = marketplace.call(abi.encodeWithSignature("withdraw()"));
        require(ok, "withdraw failed");
    }

    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) {
        return this.onERC721Received.selector;
    }

    /// @dev Off by default, so a sale hits the deferred path; turned on so the
    ///      later withdraw can succeed and prove the money was only held.
    bool public accepting;

    function setAccepting(bool on) external { accepting = on; }

    receive() external payable {
        require(accepting, "not accepting");
    }
}
