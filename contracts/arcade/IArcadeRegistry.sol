// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/**
 * @title IArcadeRegistry
 * @notice The slice of ArcadeRegistry the launchpad needs. Kept as an interface
 *         so the curve depends on a shape rather than on the registry's code,
 *         and so a test can substitute a stub without deploying the real thing.
 *
 * The struct must stay byte-identical to ArcadeRegistry's. If a field is ever
 * inserted in the middle of that struct, `game()` here decodes garbage and the
 * curve reads the wrong verification state — which, given what it gates, is
 * about the worst silent failure in this system. ArcadeRegistry has no upgrade
 * path, so today that cannot happen; if one is ever added, this is the thing it
 * breaks.
 */
interface IArcadeRegistry {
    enum DevStatus { Active, Paused, Retired }
    enum Verification { None, Verified, Flagged }

    struct Game {
        address developer;
        string  gameName;
        string  website;
        string  metadataURI;
        address tokenAddress;
        DevStatus status;
        Verification verification;
        string  verificationNote;
        uint64  registeredAt;
        uint64  updatedAt;
    }

    function game(uint256 gameId) external view returns (Game memory);
    function gameCount() external view returns (uint256);
}
