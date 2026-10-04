/**
 * Prove which Arcade Union chain we are actually connected to.
 *
 * THE PROBLEM THIS EXISTS FOR
 *   The devnet, the Fuji L1 and the MAINNET L1 all have chain ID 242424. That
 *   is deliberate, but it means `chainId !== 242424n` passes on all three and
 *   the hardhat network NAME is the only thing standing between a test deploy
 *   and the real chain. A mistyped --network is otherwise undetectable.
 *
 *   A genesis block hash is unforgeable and unique per chain, so that is what
 *   is checked here. Run this before any mainnet deploy, and wire it into
 *   scripts that touch real state.
 *
 *   Usage:  npx hardhat run scripts/assert-chain.js --network arcademainnet
 *           const { assertChain } = require("./assert-chain");
 *           await assertChain("arcademainnet");
 */
const GENESIS = {
  arcademainnet: "0xdd9eb53913470e7c6d0e728806a3e800ad961123027eaa3e16069259b3fb7962",
  arcadefuji:    "0x106daee08107b719a7fca2af22142a1ef1eac792ee636df6bf90b4551ddaa579",
  // The 20,000,000,000-genesis relaunch, rehearsed on the local network.
  // Not a real chain; here so the rehearsal runs through the same guard every
  // real deploy does rather than around it.
  arcade20b:     "0xb6a79612edb7e60ee7e636f685908b766ce7713f770069023e58ae5e7cd55bc2",
};

async function assertChain(expected) {
  const { ethers, network } = require("hardhat");
  const want = GENESIS[expected];
  if (!want) throw new Error(`assert-chain: no genesis recorded for "${expected}"`);
  if (network.name !== expected) {
    throw new Error(`assert-chain: running on hardhat network "${network.name}", expected "${expected}"`);
  }
  const g = await ethers.provider.send("eth_getBlockByNumber", ["0x0", false]);
  if (!g || !g.hash) throw new Error("assert-chain: could not read the genesis block");
  if (g.hash.toLowerCase() !== want.toLowerCase()) {
    const known = Object.entries(GENESIS).find(([, h]) => h.toLowerCase() === g.hash.toLowerCase());
    throw new Error(
      `assert-chain: WRONG CHAIN.\n` +
      `  expected ${expected} (genesis ${want})\n` +
      `  connected to genesis ${g.hash}` + (known ? ` — that is ${known[0]}` : " — unrecognised chain") + `\n` +
      `  Refusing to continue. Chain ID is 242424 on every Arcade Union chain and cannot tell them apart.`
    );
  }
  const net = await ethers.provider.getNetwork();
  return { network: expected, chainId: net.chainId.toString(), genesis: g.hash };
}

module.exports = { assertChain, GENESIS };

if (require.main === module) {
  const target = process.env.ASSERT_CHAIN || require("hardhat").network.name;
  assertChain(target)
    .then((r) => { console.log(`  OK — ${r.network}, chainId ${r.chainId}, genesis ${r.genesis.slice(0, 18)}…`); })
    .catch((e) => { console.error("\n" + e.message + "\n"); process.exit(1); });
}
