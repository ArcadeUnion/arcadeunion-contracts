// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/**
 * @title IGraduationTarget
 * @notice Where a curve's liquidity goes when it graduates.
 *
 * Deliberately one tiny interface rather than an AMM import. The AMM is not
 * built yet, and the migration is the most dangerous moment in a launchpad's
 * life — the whole reserve moves between two contracts in one transaction.
 * Keeping it behind a boundary means the curve can be written, tested and
 * reviewed now, and the AMM can be audited separately without either one
 * reaching into the other.
 *
 * The implementation receives native ARCU as `msg.value` and `tokenAmount` of
 * `token`, already transferred, and is expected to create a pool and burn the
 * LP tokens so the liquidity cannot be withdrawn again.
 */
interface IGraduationTarget {
    function onGraduate(address token, uint256 tokenAmount, uint256 gameId) external payable;
}
