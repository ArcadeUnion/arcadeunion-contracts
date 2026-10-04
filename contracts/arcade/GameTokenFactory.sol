// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {GameToken} from "./GameToken.sol";

/**
 * @title GameTokenFactory
 * @notice Deploys GameToken contracts and records them so Arcade Union can find
 *         them. "Build the game. Arcade Union handles the Web3."
 *
 * PERMISSIONLESS BY DESIGN
 * Anyone can call `createToken`. There is no allowlist, no fee and no approval
 * step, because a chain where deploying needs permission is not a chain anyone
 * should build a business on. Arcade Union's role is discovery and trust
 * signalling, not gatekeeping.
 *
 * That is why `isFactoryToken` exists and why it means exactly one thing:
 * *this contract deployed that token.* It is a statement about provenance, not
 * an endorsement. A token can be factory-deployed and still be a bad idea.
 * Anything resembling "verified by Arcade Union" belongs in a separate registry
 * with separate governance — see the ArcadeRegistry milestone — and must never
 * be conflated with this flag.
 *
 * WHY THE FACTORY HOLDS NO POWER OVER WHAT IT DEPLOYS
 * GameToken has no owner and no admin, so the factory cannot mint, pause, seize
 * or upgrade anything it creates. Once `createToken` returns, this contract's
 * only remaining relationship to that token is having remembered the address.
 *
 * GAS
 * Each call deploys a full ERC-20, so it is not cheap — but ARCU pays for it,
 * and on our own L1 the fee config is ours to set.
 */
contract GameTokenFactory {
    /// @notice Every token this factory has deployed, in creation order.
    address[] public allTokens;

    /// @notice True only for tokens deployed BY THIS FACTORY. Provenance, not
    ///         endorsement. See the contract notes.
    mapping(address => bool) public isFactoryToken;

    /// @notice Tokens created by each caller.
    mapping(address => address[]) private _byCreator;

    event GameTokenCreated(
        address indexed token,
        address indexed creator,
        address indexed owner,
        string name,
        string symbol,
        uint256 totalSupply,
        string gameName
    );

    error ZeroAddress();
    error ZeroSupply();
    error EmptyName();

    /**
     * @notice Deploy a game token. The whole supply goes to `owner`.
     * @param totalSupply_ in WHOLE TOKENS — 100000000 means 100,000,000 tokens,
     *        not 100,000,000 wei. The token scales by its own decimals. This is
     *        the parameter people get wrong, so it takes the human-readable unit.
     * @return token address of the deployed GameToken
     */
    function createToken(
        string calldata name_,
        string calldata symbol_,
        uint256 totalSupply_,
        address owner_,
        string calldata gameName_
    ) external returns (address token) {
        if (owner_ == address(0)) revert ZeroAddress();
        if (totalSupply_ == 0) revert ZeroSupply();
        if (bytes(name_).length == 0 || bytes(symbol_).length == 0) revert EmptyName();

        token = address(new GameToken(name_, symbol_, totalSupply_, owner_, gameName_));

        allTokens.push(token);
        isFactoryToken[token] = true;
        _byCreator[msg.sender].push(token);

        emit GameTokenCreated(token, msg.sender, owner_, name_, symbol_, totalSupply_, gameName_);
    }

    /// @notice How many tokens this factory has deployed.
    function tokenCount() external view returns (uint256) {
        return allTokens.length;
    }

    /// @notice Tokens deployed by one creator.
    function tokensByCreator(address creator) external view returns (address[] memory) {
        return _byCreator[creator];
    }

    /**
     * @notice A page of deployed tokens, newest-agnostic (creation order).
     * @dev Paged because `allTokens` grows without bound and returning it whole
     *      would eventually exceed the RPC response limit. `offset` past the end
     *      returns empty rather than reverting — a UI paging off the end should
     *      get a blank page, not an error.
     */
    function tokensPaged(uint256 offset, uint256 limit)
        external view returns (address[] memory page)
    {
        uint256 total = allTokens.length;
        if (offset >= total) return new address[](0);
        uint256 end = offset + limit;
        if (end > total) end = total;
        page = new address[](end - offset);
        for (uint256 i = offset; i < end; ++i) {
            page[i - offset] = allTokens[i];
        }
    }
}
