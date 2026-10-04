// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Capped} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Capped.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";

/**
 * @title ArcadeUnionToken ($ARCU)
 * @notice ERC-20 for the ArcadeUnion ecosystem on Avalanche C-Chain.
 *
 * Design constraints, all deliberate:
 *
 *  - Supply is hard-capped at 20,000,000,000 ARCU by ERC20Capped. The cap is set
 *    once in the constructor and there is no function, anywhere, that can raise it.
 *  - 2,000,000,000 ARCU (10% of the cap) is minted at genesis to the treasury, to
 *    fund liquidity. It is treasury-held, not circulating.
 *  - The remaining 18,000,000,000 enters supply only through EmissionController,
 *    which is the sole holder of MINTER_ROLE.
 *  - There is NO pause function. A pausable token is a standing rug-risk and
 *    contradicts a community-run claim.
 *  - This contract is NOT upgradeable. What is deployed is what runs, forever.
 */
contract ArcadeUnionToken is ERC20, ERC20Capped, ERC20Burnable, AccessControl {
    bytes32 public constant MINTER_ROLE = keccak256("MINTER_ROLE");

    uint256 public constant MAX_SUPPLY = 20_000_000_000 ether; // 20e9 * 1e18
    uint256 public constant GENESIS_TREASURY_MINT = 2_000_000_000 ether;

    error ZeroAddress();

    /**
     * @param treasury Receives the genesis pre-mint. Should be a multisig.
     * @param admin    Receives DEFAULT_ADMIN_ROLE. Should be a multisig behind a timelock.
     */
    constructor(address treasury, address admin)
        ERC20("Arcade Union Token", "ARCU")
        ERC20Capped(MAX_SUPPLY)
    {
        if (treasury == address(0) || admin == address(0)) revert ZeroAddress();

        _grantRole(DEFAULT_ADMIN_ROLE, admin);

        // The only mint that is not performed by the EmissionController.
        _mint(treasury, GENESIS_TREASURY_MINT);
    }

    /// @notice Mint new ARCU. Restricted to MINTER_ROLE (the EmissionController).
    /// @dev Reverts via ERC20Capped if this would exceed MAX_SUPPLY.
    function mint(address to, uint256 amount) external onlyRole(MINTER_ROLE) {
        _mint(to, amount);
    }

    // ERC20Capped is the only base that overrides _update, but Solidity requires
    // the override to be explicit when more than one base is inherited.
    function _update(address from, address to, uint256 value)
        internal
        override(ERC20, ERC20Capped)
    {
        super._update(from, to, value);
    }
}
