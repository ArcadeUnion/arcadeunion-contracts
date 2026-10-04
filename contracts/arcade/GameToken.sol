// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";

/**
 * @title GameToken
 * @notice A game's own currency on Arcade Union Network. ARCU remains the gas.
 *
 * Deliberately the most boring ERC-20 that can work. The entire supply is minted
 * once, at construction, to the address the developer nominates. After that the
 * contract has no privileged actor at all — there is no owner, no admin, no
 * pauser and no role to grant.
 *
 * WHAT IS DELIBERATELY ABSENT, AND WHY
 *
 *   NO MINT FUNCTION. Supply is whatever was set at construction, forever. A
 *   token a developer can mint more of is a token a player cannot reason about,
 *   and "we promise not to" is not a property — it is a hope.
 *
 *   NO OWNER. Ownable was considered and dropped: with no mint, no pause and no
 *   fee to configure, an owner could do nothing except be compromised. The
 *   `owner` a developer supplies is simply who RECEIVES the supply, which is a
 *   constructor argument rather than a stored power.
 *
 *   NO TRANSFER FEES OR TAXES. Every transfer moves exactly the amount sent.
 *
 *   NO BLACKLIST, NO FREEZE, NO SEIZURE. Nobody can stop a holder moving their
 *   own balance, including us.
 *
 *   NOT UPGRADEABLE. No proxy. The code at the address is the code forever, so
 *   verifying it once is worth something.
 *
 * THE ONE THING THAT WAS ADDED: ERC20Burnable
 *
 * `burn` and `burnFrom` let a HOLDER destroy their OWN tokens (or tokens they
 * hold an allowance for). It is not an admin power and cannot be used against
 * anyone. It is included because a game economy with no sink inflates forever,
 * and every mechanic a developer might want — crafting, repairs, entry fees,
 * consumables — needs somewhere for tokens to go. Without it, a developer's only
 * option is a burn ADDRESS, which leaves the supply figure permanently
 * misleading.
 */
contract GameToken is ERC20, ERC20Burnable {
    /// @notice Arcade Union game this token belongs to. Informational only —
    ///         nothing on-chain enforces it, and nothing should.
    string public gameName;

    error ZeroAddress();
    error ZeroSupply();

    /**
     * @param name_      token name, e.g. "Pixel Racers Fuel"
     * @param symbol_    ticker, e.g. "RACE"
     * @param totalSupply_ whole tokens (NOT wei) — the factory scales by decimals
     * @param owner_     receives the entire supply at construction
     * @param gameName_  the game this belongs to, for discovery
     */
    constructor(
        string memory name_,
        string memory symbol_,
        uint256 totalSupply_,
        address owner_,
        string memory gameName_
    ) ERC20(name_, symbol_) {
        if (owner_ == address(0)) revert ZeroAddress();
        if (totalSupply_ == 0) revert ZeroSupply();

        gameName = gameName_;
        // The only mint that will ever happen.
        _mint(owner_, totalSupply_ * 10 ** decimals());
    }
}
