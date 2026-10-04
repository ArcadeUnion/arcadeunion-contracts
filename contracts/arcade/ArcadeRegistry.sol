// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";

/**
 * @title ArcadeRegistry
 * @notice Discovery for games on Arcade Union Network. Not permission to be one.
 *
 * THE DISTINCTION THIS CONTRACT EXISTS TO ENFORCE
 *
 *   "DEPLOYED ON ARCADE UNION NETWORK" is a fact about the chain. It needs no
 *   registry and no permission — anyone can deploy anything, and this contract
 *   has no say in it.
 *
 *   "VERIFIED BY ARCADE UNION" is an opinion held by Arcade Union. It is useful
 *   precisely because it is someone's judgement rather than a chain fact.
 *
 * Everywhere those two get conflated, the second quietly becomes a gate on the
 * first. So they are separated here by ACCESS CONTROL rather than by convention:
 *
 *   The DEVELOPER owns the entry. They register it, they edit it, they retire
 *   it. Arcade Union cannot edit a game's details, cannot retire it and cannot
 *   delete it. There is deliberately no function for any of those.
 *
 *   ARCADE UNION owns only the verification field. It can vouch, withdraw a
 *   vouch, or warn — and that is the entire extent of its power here.
 *
 * Neither party can write in the other's column. That is the whole design.
 *
 * WHY FLAGGED EXISTS
 * A registry that can only say good things is a marketing list, and its "verified"
 * badge means nothing because nothing is ever un-badged. Being able to publish a
 * warning is what makes the positive signal worth anything.
 *
 * ON SPAM
 * Registration is permissionless and free, so the registry will accumulate junk.
 * That is accepted rather than solved: a fee would be a gate, and gates are the
 * thing this contract is built to avoid. Discovery is expected to filter by
 * verification, so spam entries exist and nobody looks at them.
 */
contract ArcadeRegistry is AccessControl {
    /// @notice May set verification status. Held by Arcade Union.
    bytes32 public constant VERIFIER_ROLE = keccak256("VERIFIER_ROLE");

    /// @notice The developer's own lifecycle for their game. Only they set it.
    enum DevStatus { Active, Paused, Retired }

    /// @notice Arcade Union's opinion. Only a verifier sets it.
    enum Verification { None, Verified, Flagged }

    struct Game {
        address developer;       // owns this entry. NOT Arcade Union.
        string  gameName;
        string  website;
        string  metadataURI;
        address tokenAddress;    // optional — a game may use ARCU directly
        DevStatus status;        // developer-controlled
        Verification verification; // Arcade-Union-controlled
        string  verificationNote;  // why, so a badge is never unexplained
        uint64  registeredAt;
        uint64  updatedAt;
    }

    mapping(uint256 => Game) private _games;
    mapping(uint256 => address[]) private _nftContracts;
    mapping(uint256 => address[]) private _itemContracts;
    mapping(address => uint256[]) private _byDeveloper;

    uint256 public gameCount;

    event GameRegistered(uint256 indexed gameId, address indexed developer, string gameName);
    event GameUpdated(uint256 indexed gameId);
    event GameStatusSet(uint256 indexed gameId, DevStatus status);
    event GameOwnershipTransferred(uint256 indexed gameId, address indexed from, address indexed to);
    event ContractLinked(uint256 indexed gameId, address indexed contractAddr, string kind);
    event VerificationSet(uint256 indexed gameId, Verification verification, string note);

    error ZeroAddress();
    error EmptyName();
    error NoSuchGame(uint256 gameId);
    error NotTheDeveloper(uint256 gameId, address caller);
    error AlreadyLinked(uint256 gameId, address contractAddr);

    constructor(address admin) {
        if (admin == address(0)) revert ZeroAddress();
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(VERIFIER_ROLE, admin);
    }

    modifier onlyDeveloper(uint256 gameId) {
        if (gameId == 0 || gameId > gameCount) revert NoSuchGame(gameId);
        if (_games[gameId].developer != msg.sender) revert NotTheDeveloper(gameId, msg.sender);
        _;
    }

    // --- the developer's column ---------------------------------------------

    /// @notice Register a game. Permissionless — no approval, no fee, no allowlist.
    function registerGame(
        string calldata gameName,
        string calldata website,
        string calldata metadataURI,
        address tokenAddress
    ) external returns (uint256 gameId) {
        if (bytes(gameName).length == 0) revert EmptyName();
        gameId = ++gameCount;
        Game storage g = _games[gameId];
        g.developer = msg.sender;
        g.gameName = gameName;
        g.website = website;
        g.metadataURI = metadataURI;
        g.tokenAddress = tokenAddress;      // address(0) is valid: "we use ARCU"
        g.status = DevStatus.Active;
        g.registeredAt = uint64(block.timestamp);
        g.updatedAt = uint64(block.timestamp);
        _byDeveloper[msg.sender].push(gameId);
        emit GameRegistered(gameId, msg.sender, gameName);
    }

    function updateGame(
        uint256 gameId,
        string calldata gameName,
        string calldata website,
        string calldata metadataURI,
        address tokenAddress
    ) external onlyDeveloper(gameId) {
        if (bytes(gameName).length == 0) revert EmptyName();
        Game storage g = _games[gameId];
        g.gameName = gameName;
        g.website = website;
        g.metadataURI = metadataURI;
        g.tokenAddress = tokenAddress;
        g.updatedAt = uint64(block.timestamp);
        emit GameUpdated(gameId);
    }

    /**
     * @notice Link an NFT or item contract to this game.
     * @dev Deliberately does NOT check the contract came from an Arcade Union
     *      factory. A developer who wrote their own ERC-721 is still building on
     *      this network, and refusing to list them would make the registry a gate.
     *      Factory provenance is a separate, independently checkable fact: ask the
     *      factory's `isFactoryToken` / `isFactoryCollection`.
     */
    function linkNftContract(uint256 gameId, address c) external onlyDeveloper(gameId) {
        _link(_nftContracts[gameId], gameId, c, "nft");
    }

    function linkItemContract(uint256 gameId, address c) external onlyDeveloper(gameId) {
        _link(_itemContracts[gameId], gameId, c, "items");
    }

    function _link(address[] storage list, uint256 gameId, address c, string memory kind) private {
        if (c == address(0)) revert ZeroAddress();
        for (uint256 i = 0; i < list.length; ++i) {
            if (list[i] == c) revert AlreadyLinked(gameId, c);
        }
        list.push(c);
        _games[gameId].updatedAt = uint64(block.timestamp);
        emit ContractLinked(gameId, c, kind);
    }

    /// @notice The developer's own lifecycle. Arcade Union cannot set this.
    function setStatus(uint256 gameId, DevStatus status) external onlyDeveloper(gameId) {
        _games[gameId].status = status;
        _games[gameId].updatedAt = uint64(block.timestamp);
        emit GameStatusSet(gameId, status);
    }

    /// @notice Hand the entry to another address — a studio handover, or a
    ///         compromised key moving to a safe one.
    function transferGameOwnership(uint256 gameId, address to) external onlyDeveloper(gameId) {
        if (to == address(0)) revert ZeroAddress();
        address from = _games[gameId].developer;
        _games[gameId].developer = to;
        _games[gameId].updatedAt = uint64(block.timestamp);
        _byDeveloper[to].push(gameId);
        emit GameOwnershipTransferred(gameId, from, to);
    }

    // --- Arcade Union's column ----------------------------------------------

    /**
     * @notice Vouch for a game, withdraw a vouch, or warn about one.
     * @dev This is the ONLY thing a verifier can do. There is no function here
     *      that edits a game's details, changes its developer status, or removes
     *      it — and there must never be one.
     * @param note why. A badge with no reasoning is not a trust signal.
     */
    function setVerification(uint256 gameId, Verification v, string calldata note)
        external onlyRole(VERIFIER_ROLE)
    {
        if (gameId == 0 || gameId > gameCount) revert NoSuchGame(gameId);
        _games[gameId].verification = v;
        _games[gameId].verificationNote = note;
        emit VerificationSet(gameId, v, note);
    }

    // --- reads ---------------------------------------------------------------

    function game(uint256 gameId) external view returns (Game memory) {
        if (gameId == 0 || gameId > gameCount) revert NoSuchGame(gameId);
        return _games[gameId];
    }

    function nftContracts(uint256 gameId) external view returns (address[] memory) {
        return _nftContracts[gameId];
    }

    function itemContracts(uint256 gameId) external view returns (address[] memory) {
        return _itemContracts[gameId];
    }

    function gamesByDeveloper(address developer) external view returns (uint256[] memory) {
        return _byDeveloper[developer];
    }

    /// @dev Paged, and past the end returns empty rather than reverting.
    function gamesPaged(uint256 offset, uint256 limit) external view returns (uint256[] memory page) {
        if (offset >= gameCount) return new uint256[](0);
        uint256 end = offset + limit;
        if (end > gameCount) end = gameCount;
        page = new uint256[](end - offset);
        for (uint256 i = offset; i < end; ++i) page[i - offset] = i + 1;   // ids are 1-based
    }
}
