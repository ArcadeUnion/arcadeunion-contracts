// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";

/**
 * @title ArcadeUnionTimelock
 * @notice The 48-hour delay that sits between the treasury Safe and
 *         DEFAULT_ADMIN_ROLE on ArcadeUnionToken.
 *
 * WHY THIS EXISTS
 *   The Safe is 2-of-2 and both seeds are held by one person in one place.
 *   That is strong against a key stolen remotely and worth nothing against
 *   somebody standing in the room. Two signatures can currently grant
 *   MINTER_ROLE and mint the 18,000,000,000 ARCU still under the cap, with no
 *   delay and no public warning.
 *
 *   A delay does not stop a signature. It stops a signature being USEFUL:
 *   nothing moves for 48 hours, the pending operation is visible on-chain the
 *   whole time, and it can be cancelled. That is the property that makes a
 *   coerced transaction pointless, and no change to the signer set achieves it.
 *
 * WHY THERE IS NO CODE HERE
 *   This contract adds NOTHING to OpenZeppelin's TimelockController. It exists
 *   only so Hardhat compiles an artifact for it under a name that says what it
 *   is for. Custom code on the contract that holds mint authority is exactly
 *   the code nobody should have to audit — the whole value of this one is that
 *   it is the standard implementation, byte for byte.
 *
 * DEPLOYMENT PARAMETERS — see scripts/deploy-timelock.js
 *   minDelay   172800 (48 hours)
 *   proposers  [Safe]   — and OZ v5 gives proposers CANCELLER_ROLE too
 *   executors  [Safe]   — see the runbook on why not address(0)
 *   admin      address(0) — self-administered, so there is no backdoor role
 *                           that could shorten the delay without going through it
 *
 * THE ONE WAY THIS KILLS THE TOKEN
 *   ArcadeUnionToken is NOT upgradeable and DEFAULT_ADMIN_ROLE is the only way
 *   MINTER_ROLE can ever be granted to the EmissionController. Hand admin to a
 *   timelock the Safe cannot actually drive and the emission schedule can never
 *   start, permanently, with no way to fix it. Grant first, verify BOTH hold the
 *   role, rehearse a full schedule-and-execute, and only then renounce.
 */
contract ArcadeUnionTimelock is TimelockController {
    constructor(uint256 minDelay, address[] memory proposers, address[] memory executors, address admin)
        TimelockController(minDelay, proposers, executors, admin)
    {}
}
