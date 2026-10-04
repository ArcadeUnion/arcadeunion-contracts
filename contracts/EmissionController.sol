// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ArcadeUnionToken} from "./ArcadeUnionToken.sol";

/**
 * @title EmissionController
 * @notice Releases the 18,000,000,000 ARCU that is not pre-minted at genesis,
 *         on a schedule that tapers ~25% a year and never reaches zero.
 *
 * WHY A CUMULATIVE CURVE, NOT A PER-DAY DRIP:
 *   Minting a fixed amount per period and accumulating lets rounding drift. Drift
 *   against a hard cap eventually makes every mint revert. Instead this contract
 *   computes the total that SHOULD have been emitted by now and mints the
 *   difference. Rounding cannot accumulate, and a missed day self-corrects on the
 *   next call rather than being lost forever.
 *
 * mint() is permissionless and idempotent. Anyone may call it; calling twice in
 * one block simply mints zero the second time.
 *
 * Years are 365 days exactly, measured from the genesis timestamp. They are not
 * calendar years and do not shift for leap years.
 */
contract EmissionController is AccessControl {
    ArcadeUnionToken public immutable token;

    address public immutable nodeRewards;
    address public immutable gameRewards;
    address public immutable ecosystem;

    uint256 public immutable genesis;

    uint256 public constant YEAR = 365 days;
    uint256 public constant SCHEDULE_YEARS = 30;

    /// @notice Sum of the whole schedule. Cap minus this minus the genesis
    ///         pre-mint is dust that is intentionally never minted.
    uint256 public constant TOTAL_EMISSION = 17996952198994431748602096376;

    /// @notice Total minted by this contract so far.
    uint256 public totalEmitted;

    event Emitted(uint256 amount, uint256 toNodes, uint256 toGames, uint256 toEcosystem);

    error ZeroAddress();
    error NothingToMint();

    constructor(
        ArcadeUnionToken _token,
        address _nodeRewards,
        address _gameRewards,
        address _ecosystem,
        uint256 _genesis,
        address admin
    ) {
        if (
            address(_token) == address(0) || _nodeRewards == address(0) ||
            _gameRewards == address(0) || _ecosystem == address(0) || admin == address(0)
        ) revert ZeroAddress();

        token = _token;
        nodeRewards = _nodeRewards;
        gameRewards = _gameRewards;
        ecosystem = _ecosystem;
        genesis = _genesis;

        _grantRole(DEFAULT_ADMIN_ROLE, admin);
    }

    /// @notice Annual emission table, in wei. Index 0 is year 1.
    function annualTable() public pure returns (uint256[SCHEDULE_YEARS] memory t) {
        t[0] = 4500000000000000000000000000;   // year 1: 4,500,000,000.00 ARCU
        t[1] = 3600000000000000000000000000;   // year 2: 3,600,000,000.00 ARCU
        t[2] = 2700000000000000000000000000;   // year 3: 2,700,000,000.00 ARCU
        t[3] = 1800000000000000000000000000;   // year 4: 1,800,000,000.00 ARCU
        t[4] = 1350000000000000000000000000;   // year 5: 1,350,000,000.00 ARCU
        t[5] = 1012500000000000000000000000;   // year 6: 1,012,500,000.00 ARCU
        t[6] = 759375000000000000000000000;   // year 7: 759,375,000.00 ARCU
        t[7] = 569531250000000000000000000;   // year 8: 569,531,250.00 ARCU
        t[8] = 427148437500000000000000000;   // year 9: 427,148,437.50 ARCU
        t[9] = 320361328125000000000000000;   // year 10: 320,361,328.12 ARCU
        t[10] = 240270996093750000000000000;   // year 11: 240,270,996.09 ARCU
        t[11] = 180203247070312500000000000;   // year 12: 180,203,247.07 ARCU
        t[12] = 135152435302734375000000000;   // year 13: 135,152,435.30 ARCU
        t[13] = 101364326477050781250000000;   // year 14: 101,364,326.48 ARCU
        t[14] = 76023244857788085937500000;   // year 15: 76,023,244.86 ARCU
        t[15] = 57017433643341064453125000;   // year 16: 57,017,433.64 ARCU
        t[16] = 42763075232505798339843750;   // year 17: 42,763,075.23 ARCU
        t[17] = 32072306424379348754882812;   // year 18: 32,072,306.42 ARCU
        t[18] = 24054229818284511566162109;   // year 19: 24,054,229.82 ARCU
        t[19] = 18040672363713383674621582;   // year 20: 18,040,672.36 ARCU
        t[20] = 13530504272785037755966187;   // year 21: 13,530,504.27 ARCU
        t[21] = 10147878204588778316974640;   // year 22: 10,147,878.20 ARCU
        t[22] = 7610908653441583737730980;   // year 23: 7,610,908.65 ARCU
        t[23] = 5708181490081187803298235;   // year 24: 5,708,181.49 ARCU
        t[24] = 4281136117560890852473676;   // year 25: 4,281,136.12 ARCU
        t[25] = 3210852088170668139355257;   // year 26: 3,210,852.09 ARCU
        t[26] = 2408139066128001104516443;   // year 27: 2,408,139.07 ARCU
        t[27] = 1806104299596000828387332;   // year 28: 1,806,104.30 ARCU
        t[28] = 1354578224697000621290499;   // year 29: 1,354,578.22 ARCU
        t[29] = 1015933668522750465967874;   // year 30: 1,015,933.67 ARCU
    }

    /// @notice Total ARCU that should have been emitted by `timestamp`.
    /// @dev Linear within a year; steps down at each year boundary.
    function cumulativeEmissionAt(uint256 timestamp) public view returns (uint256) {
        if (timestamp <= genesis) return 0;

        uint256 elapsed = timestamp - genesis;
        uint256 y = elapsed / YEAR;
        if (y >= SCHEDULE_YEARS) return TOTAL_EMISSION;

        uint256[SCHEDULE_YEARS] memory t = annualTable();

        uint256 cum;
        for (uint256 i = 0; i < y; ++i) {
            cum += t[i];
        }
        cum += (t[y] * (elapsed % YEAR)) / YEAR;

        return cum;
    }

    /// @notice ARCU currently mintable.
    function mintable() public view returns (uint256) {
        return cumulativeEmissionAt(block.timestamp) - totalEmitted;
    }

    /**
     * @notice Mint everything owed up to now and split it 6:2:1.
     * @dev Permissionless by design. The split is exact integer arithmetic;
     *      any remainder wei goes to the node share so nothing is stranded.
     *
     *      nodes 6/9 = 66.666..%, games 2/9 = 22.222..%, ecosystem 1/9 = 11.111..%
     *      As a share of the 20B cap this is 60/20/10, with the remaining 10%
     *      pre-minted to the treasury at genesis.
     */
    function mint() external {
        uint256 amount = mintable();
        if (amount == 0) revert NothingToMint();

        totalEmitted += amount;

        uint256 toGames = (amount * 2) / 9;
        uint256 toEcosystem = amount / 9;
        uint256 toNodes = amount - toGames - toEcosystem; // absorbs the remainder

        token.mint(nodeRewards, toNodes);
        token.mint(gameRewards, toGames);
        token.mint(ecosystem, toEcosystem);

        emit Emitted(amount, toNodes, toGames, toEcosystem);
    }
}
