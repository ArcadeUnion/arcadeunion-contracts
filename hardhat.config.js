require("@nomicfoundation/hardhat-toolbox");
require("dotenv").config();

// Deployment keys are NEVER stored in this repo. They come from a .env file
// that is git-ignored, or better, from a hardware wallet for mainnet.
// Wallets export private keys with or without the leading "0x" depending on the
// app. Hardhat requires it. Normalise so a missing prefix isn't a confusing
// "invalid private key" error twenty minutes into setup.
const RAW_KEY = (process.env.DEPLOYER_PRIVATE_KEY || "").trim();
const DEPLOYER_KEY = RAW_KEY
  ? (RAW_KEY.startsWith("0x") ? RAW_KEY : `0x${RAW_KEY}`)
  : undefined;

// Separate key for the Arcade Union devnet. Deliberately NOT the same variable:
// a devnet key is a throwaway holding valueless test ARCU, and reusing the
// mainnet-capable DEPLOYER_PRIVATE_KEY here would put it on a dev machine for
// no reason.
const RAW_ARCADE_MAIN = (process.env.ARCADE_MAINNET_PRIVATE_KEY || "").trim();
const ARCADE_MAIN_KEY = RAW_ARCADE_MAIN
  ? (RAW_ARCADE_MAIN.startsWith("0x") ? RAW_ARCADE_MAIN : `0x${RAW_ARCADE_MAIN}`)
  : "";
const RAW_ARCADE_FUJI = (process.env.ARCADE_FUJI_PRIVATE_KEY || "").trim();
const ARCADE_FUJI_KEY = RAW_ARCADE_FUJI
  ? (RAW_ARCADE_FUJI.startsWith("0x") ? RAW_ARCADE_FUJI : `0x${RAW_ARCADE_FUJI}`)
  : undefined;

const RAW_ARCADE = (process.env.ARCADE_PRIVATE_KEY || "").trim();
const ARCADE_KEY = RAW_ARCADE
  ? (RAW_ARCADE.startsWith("0x") ? RAW_ARCADE : `0x${RAW_ARCADE}`)
  : undefined;

module.exports = {
  solidity: {
    version: "0.8.24",
    settings: {
      optimizer: { enabled: true, runs: 200 },
      // Cancun. OpenZeppelin 5.6's ERC721 path uses MCOPY (via Bytes.sol), which
      // paris does not have. Avalanche C-Chain has supported Cancun opcodes since
      // the Durango upgrade, and a Fuji deploy proves it empirically.
      //
      // NOTE: the first Fuji deployment of the token + controller was compiled
      // with evmVersion "paris". Those addresses stay verified under those
      // settings; re-verifying them after this change would fail. Deploy the full
      // set together on the next pass.
      evmVersion: "cancun",
    },
  },
  networks: {
    hardhat: { chainId: 31337 },
    // Arcade Union Devnet — our own L1, ARCU as native gas.
    //
    // The RPC path carries a blockchain ID that CHANGES every time genesis
    // changes, so it lives in .env rather than here. Get the current one from
    // the server: arcade-network/scripts/start-network.sh prints it.
    //
    // The node binds to localhost, so reaching it from a laptop needs a tunnel:
    //   ssh -L 9654:127.0.0.1:9654 <server>
    arcadeunion: {
      url: process.env.ARCADE_RPC || "http://127.0.0.1:9654",
      chainId: 242424,
      accounts: ARCADE_KEY ? [ARCADE_KEY] : [],
    },
    // Arcade Union L1 on the Avalanche FUJI testnet — a different network from
    // the devnet above, with different state.
    //
    // IT HAS THE SAME CHAIN ID, 242424. That is deliberate, and it means no
    // script can tell the two apart: every deploy script here guards with
    // `chainId !== 242424n`, which passes on BOTH. The network NAME is the only
    // protection against deploying to the wrong chain, which is exactly why this
    // is a separate entry with its own URL and its own key rather than a
    // different value for ARCADE_RPC.
    //
    // Published, so no tunnel is needed.
    arcadefuji: {
      url: process.env.ARCADE_FUJI_RPC || "https://chain.arcadeunion.com/rpc",
      chainId: 242424,
      accounts: ARCADE_FUJI_KEY ? [ARCADE_FUJI_KEY] : [],
    },
    // Arcade Union L1 on AVALANCHE MAINNET. Real chain, real AVAX securing it.
    //
    // SAME CHAIN ID AGAIN -- 242424 on the devnet, on Fuji and here. Three chains
    // no script can tell apart from chainId alone. Before deploying or writing
    // anything here, run the genesis-hash check, which CAN tell them apart:
    //   npx hardhat run scripts/assert-chain.js --network arcademainnet
    // Genesis: 0xdd9eb53913470e7c6d0e728806a3e800ad961123027eaa3e16069259b3fb7962
    //
    // The node binds to localhost ON THE SERVER, so this needs a tunnel:
    //   ssh -L 9670:127.0.0.1:9670 citychain-live
    arcademainnet: {
      url: process.env.ARCADE_MAINNET_RPC
        || "http://127.0.0.1:9670/ext/bc/2bg411HX8DoPrGJzwcTLGiWSxizcZ5XKSoGwUMfSnndWgiWrMd/rpc",
      chainId: 242424,
      accounts: ARCADE_MAIN_KEY ? [ARCADE_MAIN_KEY] : [],
    },
    // The 20,000,000,000-genesis relaunch, rehearsed on the local network on the
    // server. Same chain ID as the other three, so it is the NAME plus the
    // genesis hash in assert-chain.js that keeps it apart.
    //   ssh -L 9656:127.0.0.1:9656 citychain-live
    arcade20b: {
      url: process.env.ARCADE_20B_RPC
        || "http://127.0.0.1:9656/ext/bc/r2nB71WHhQ2uecR827JhBiWBVdPgQo3X61GqGVJ4cpuogbBLt/rpc",
      chainId: 242424,
      accounts: ARCADE_KEY ? [ARCADE_KEY] : [],
    },
    // Local node for rehearsing the deployment script. The key below is the
    // well-known Hardhat test account #0 — public, valueless, never use elsewhere.
    localhost: {
      url: "http://127.0.0.1:8545",
      chainId: 31337,
      accounts: ["0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"],
    },
    fuji: {
      url: "https://api.avax-test.network/ext/bc/C/rpc",
      chainId: 43113,
      accounts: DEPLOYER_KEY ? [DEPLOYER_KEY] : [],
    },
    // Avalanche C-Chain mainnet.
    //
    // Added 2026-09-13 for a TOKEN-ONLY deployment, which is a narrower action
    // than the warning this note used to carry. The token grants MINTER_ROLE to
    // nobody at construction, so the other 18B cannot be minted by anyone until
    // an admin explicitly grants it. The full set — EmissionController above all,
    // whose genesis timestamp is immutable and whose mint() is permissionless —
    // still needs an audit, multisigs and hardware signing first.
    avalanche: {
      url: "https://api.avax.network/ext/bc/C/rpc",
      chainId: 43114,
      accounts: DEPLOYER_KEY ? [DEPLOYER_KEY] : [],
    },
  },
  // Snowtrace runs on Routescan now, which needs a custom chain entry rather
  // than the built-in Etherscan config. Routescan does not require a real API
  // key, but hardhat-verify insists on a non-empty string.
  etherscan: {
    apiKey: { avalancheFujiTestnet: "routescan", avalanche: "routescan" },
    customChains: [
      {
        network: "avalanche",
        chainId: 43114,
        urls: {
          apiURL: "https://api.routescan.io/v2/network/mainnet/evm/43114/etherscan",
          browserURL: "https://snowtrace.io",
        },
      },
      {
        network: "avalancheFujiTestnet",
        chainId: 43113,
        urls: {
          apiURL: "https://api.routescan.io/v2/network/testnet/evm/43113/etherscan",
          browserURL: "https://testnet.snowtrace.io",
        },
      },
    ],
  },
  sourcify: { enabled: false },
};
