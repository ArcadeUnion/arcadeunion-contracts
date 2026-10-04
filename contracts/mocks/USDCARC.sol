// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/**
 * @title USDCARC — ArcadeUnion test dollar
 * @notice A stand-in for USDC so the licence sale can be exercised on a network
 *         where nobody holds real USDC. It is worth nothing and always will be.
 *
 * DELIBERATELY NOT CALLED "USD Coin". Anyone reading the token name sees
 * immediately that this is an ArcadeUnion test instrument, not Circle's USDC.
 * A test token that impersonates a real stablecoin is how people get hurt.
 *
 * SIX DECIMALS, matching real USDC. That is the point of the mock: the sale
 * contract must be exercised against 6-decimal money, not 18, because mixing
 * the two is one of the easiest ways to mis-price by a factor of 10^12.
 *
 * Minting is open. Anyone testing can help themselves rather than queueing for
 * the deployer to hand tokens out.
 *
 * TESTNET ONLY. Never deploy this to a live network.
 */
contract USDCARC is ERC20 {
    /// @notice Tokens handed out per faucet() call: 100,000 USDCARC.
    uint256 public constant FAUCET_AMOUNT = 100_000e6;

    constructor() ERC20("ArcadeUnion Test Dollar", "USDCARC") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    /// @notice Mint any amount to any address. Open by design — this is play money.
    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    /// @notice Self-serve tap for testers, so nobody has to ask for a top-up.
    function faucet() external {
        _mint(msg.sender, FAUCET_AMOUNT);
    }
}
