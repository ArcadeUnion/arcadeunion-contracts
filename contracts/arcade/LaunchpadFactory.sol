// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {GameTokenFactory} from "./GameTokenFactory.sol";
import {BondingCurve} from "./BondingCurve.sol";
import {IArcadeRegistry} from "./IArcadeRegistry.sol";
import {IGraduationTarget} from "./IGraduationTarget.sol";

/**
 * @title LaunchpadFactory
 * @notice Creates a game token and its bonding curve in one transaction.
 *
 * EVERY LAUNCH GETS THE SAME CURVE. The shape — how much sits on the curve, how
 * much is reserved for the AMM, the virtual ARCU reserve — is fixed here at
 * deployment and cannot be chosen per launch. A developer picks their game, not
 * their curve.
 *
 * That is deliberate. If each launch could set its own parameters, the first
 * thing that would happen is curves tuned to extract more from buyers: a tiny
 * LP allocation for a huge headline multiple, or a virtual reserve set so the
 * early tranche is almost free. Buyers cannot reasonably be expected to audit a
 * curve's parameters before every purchase. One shape, published, the same for
 * everybody, is the only version of this that is fair to the person on the
 * other side of the trade.
 *
 * THE DEVELOPER'S SUPPLY IS ZERO. The token is minted to this factory and the
 * entire supply is forwarded to the curve inside the same call, so there is no
 * block in which anybody holds a free allocation. The developer ends up with
 * nothing except the game the token is attached to — they buy on the curve like
 * everyone else, at the same prices, in the same queue.
 *
 * ONE CURVE PER GAME. A stranger cannot launch a token against somebody else's
 * game, because only the registered developer may call this. And a developer
 * cannot launch a second one, because a game with two tokens is a game whose
 * holders are being diluted by its own author. The cost of that rule is that a
 * curve which never graduates cannot be replaced; the alternative is worse.
 */
contract LaunchpadFactory {
    using SafeERC20 for IERC20;

    GameTokenFactory public immutable tokenFactory;
    IArcadeRegistry public immutable registry;
    IGraduationTarget public immutable graduationTarget;

    /// @notice The one curve shape, in WHOLE tokens. Published, not negotiable.
    uint256 public immutable curveSupply;
    uint256 public immutable lpSupply;
    uint256 public immutable virtualArcu;
    uint16  public immutable feeBps;
    address public immutable feeRecipient;

    /// @notice gameId => its curve. Zero means no launch yet.
    mapping(uint256 => address) public curveForGame;
    address[] public allCurves;

    event LaunchCreated(
        uint256 indexed gameId,
        address indexed curve,
        address indexed token,
        address developer,
        string name,
        string symbol
    );

    error ZeroAddress();
    error BadParameters();
    error NoSuchGame(uint256 gameId);
    error NotTheDeveloper(address caller, address developer);
    error GameNotActive();
    error AlreadyLaunched(uint256 gameId, address existing);

    constructor(
        GameTokenFactory tokenFactory_,
        IArcadeRegistry registry_,
        IGraduationTarget graduationTarget_,
        uint256 curveSupplyWholeTokens_,
        uint256 lpSupplyWholeTokens_,
        uint256 virtualArcu_,
        uint16 feeBps_,
        address feeRecipient_
    ) {
        if (address(tokenFactory_) == address(0) || address(registry_) == address(0)) revert ZeroAddress();
        if (address(graduationTarget_) == address(0) || feeRecipient_ == address(0)) revert ZeroAddress();
        if (curveSupplyWholeTokens_ == 0 || lpSupplyWholeTokens_ == 0) revert BadParameters();

        tokenFactory = tokenFactory_;
        registry = registry_;
        graduationTarget = graduationTarget_;
        curveSupply = curveSupplyWholeTokens_;
        lpSupply = lpSupplyWholeTokens_;
        virtualArcu = virtualArcu_;
        feeBps = feeBps_;
        feeRecipient = feeRecipient_;
    }

    /// @notice Total supply each launch mints, in whole tokens.
    function totalSupplyWholeTokens() public view returns (uint256) {
        return curveSupply + lpSupply;
    }

    /**
     * @notice Launch a token and its curve for a game you own in the registry.
     * @dev The whole supply is minted here and forwarded to the curve in this
     *      same call. If that transfer ever failed the call reverts, so there is
     *      no path where this contract keeps tokens.
     */
    function launch(
        uint256 gameId,
        string calldata name_,
        string calldata symbol_
    ) external returns (address curve, address token) {
        if (gameId == 0 || gameId > registry.gameCount()) revert NoSuchGame(gameId);

        IArcadeRegistry.Game memory g = registry.game(gameId);
        if (msg.sender != g.developer) revert NotTheDeveloper(msg.sender, g.developer);
        if (g.status != IArcadeRegistry.DevStatus.Active) revert GameNotActive();

        address existing = curveForGame[gameId];
        if (existing != address(0)) revert AlreadyLaunched(gameId, existing);

        // Minted to this contract, not to the developer. The supply exists for
        // exactly as long as this transaction takes to reach the transfer below.
        token = tokenFactory.createToken(
            name_, symbol_, totalSupplyWholeTokens(), address(this), g.gameName
        );

        curve = address(new BondingCurve(
            IERC20(token),
            registry,
            graduationTarget,
            gameId,
            curveSupply * 1e18,
            lpSupply * 1e18,
            virtualArcu,
            feeBps,
            feeRecipient
        ));

        curveForGame[gameId] = curve;
        allCurves.push(curve);

        IERC20(token).safeTransfer(curve, totalSupplyWholeTokens() * 1e18);

        emit LaunchCreated(gameId, curve, token, msg.sender, name_, symbol_);
    }

    function curveCount() external view returns (uint256) {
        return allCurves.length;
    }
}
