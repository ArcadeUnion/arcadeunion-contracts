// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IGraduationTarget} from "../arcade/IGraduationTarget.sol";

/// @dev Test double. Records what graduation handed it so a test can assert on
///      the exact amounts, and can be told to revert so the curve's behaviour
///      against a hostile or broken AMM is testable too.
contract MockGraduationTarget is IGraduationTarget {
    address public lastToken;
    uint256 public lastTokenAmount;
    uint256 public lastGameId;
    uint256 public lastArcu;
    uint256 public calls;
    bool public shouldRevert;

    function setShouldRevert(bool v) external { shouldRevert = v; }

    function onGraduate(address token, uint256 tokenAmount, uint256 gameId) external payable {
        require(!shouldRevert, "target refused");
        lastToken = token;
        lastTokenAmount = tokenAmount;
        lastGameId = gameId;
        lastArcu = msg.value;
        calls++;
    }
}
