/**
 * Register The Unfinish'd in ArcadeRegistry, and hand it to the hardware wallet.
 *
 *   CHAINFILES=0x… npx hardhat run scripts/register-unfinishd.js --network arcadefuji
 *
 * WHY THIS IS NOT DEMO DATA
 *   deploy-arcade-mainnet.js deliberately registered nothing, because a
 *   registry whose first entry is invented is worse than an empty one. This is
 *   a real game with a real build, a real site and a wiki that is on this
 *   chain. That is the difference, and it is the only reason this script
 *   exists rather than being another "Pixel Racers".
 *
 * WHO ENDS UP OWNING IT
 *   registerGame makes msg.sender the developer, and msg.sender here is a hot
 *   key, because a registration is one transaction among several and the
 *   hardware wallet is not sitting in this script. So it registers and then
 *   calls transferGameOwnership to Ledger 1 in the same run, and asserts
 *   afterwards that the hot key holds nothing.
 *
 *   That leaves one block in which a laptop key could have changed the entry.
 *   For a registry row naming a website, that is an acceptable exposure; for
 *   the registry's own admin role it was not, which is why THAT was set in a
 *   constructor instead.
 *
 * The metadataURI points at the wiki's file store when one is given, so the
 * registry entry says where the game's own documentation lives ON THIS CHAIN
 * rather than only at a domain somebody has to keep renewing.
 */
const { ethers, network } = require("hardhat");
const { assertChain } = require("./assert-chain");

const DEVELOPER = "0x0c1a9724943e6169146B8c4FcF7A1e70F5849FE4";   // Ledger 1, hardware

const REGISTRY = {
  arcademainnet: "0x6e81249d0854fB9EF1564Ac986e2BB8c152EF62A",
  arcadefuji:    "0x67A3e93AEED08955A7240CE6fE4F8A43e692711C",
  // The 20,000,000,000-genesis rehearsal on the local network.
  arcade20b:     "0xA9570b0EBbaD2C539a46eDF43731e4E898C7Cf07",
};

const GAME = {
  name: "The Unfinish'd",
  website: "https://theunfinishd.world",
};

async function main() {
  const info = await assertChain(network.name);
  console.log(`\n  chain : ${info.network} (${info.chainId}), genesis ${info.genesis.slice(0, 18)}…`);

  const registryAddr = REGISTRY[network.name];
  if (!registryAddr) throw new Error(`no registry recorded for "${network.name}"`);
  const reg = await ethers.getContractAt("ArcadeRegistry", registryAddr);

  const [dep] = await ethers.getSigners();
  console.log(`  signer: ${dep.address}`);
  console.log(`  owner : ${DEVELOPER} (Ledger 1)`);

  // chainfiles://<address>/index.html — not a scheme anyone resolves yet, but
  // it says exactly where the bytes are and on which contract, which a bare
  // address would not.
  const store = process.env.CHAINFILES;
  const metadataURI = store ? `chainfiles://${store}/index.html` : GAME.website;
  console.log(`  meta  : ${metadataURI}\n`);

  // Look for it across the WHOLE registry, not just under the intended owner.
  // Checking gamesByDeveloper(DEVELOPER) only is what registered it twice on
  // Fuji: the first run's transfer failed, so the entry existed but was owned
  // by the hot key, the check looked in the wrong place, and the second run
  // happily made another one. A registry has no delete.
  const count = Number(await reg.gameCount());
  let gameId = 0;
  for (let id = count; id >= 1; id--) {
    const g = await reg.game(id);
    if (g.gameName !== GAME.name) continue;
    if (g.developer.toLowerCase() === DEVELOPER.toLowerCase()) {
      console.log(`  already registered as game ${id}, owned by Ledger 1 — nothing to do\n`);
      return;
    }
    if (g.developer.toLowerCase() === dep.address.toLowerCase()) {
      gameId = id;                       // ours, registered but never handed over
      console.log(`  found game ${id} already registered by this key — handing it over`);
      break;
    }
  }

  if (gameId === 0) {
    const r = await (await reg.registerGame(
      GAME.name, GAME.website, metadataURI, ethers.ZeroAddress   // no game token yet
    )).wait();
    const ev = r.logs.map((l) => { try { return reg.interface.parseLog(l); } catch { return null; } })
                     .find((e) => e && e.name === "GameRegistered");
    gameId = ev.args.gameId;
    console.log(`  registered as game ${gameId}  (gas ${r.gasUsed.toLocaleString("en-GB")})`);
  }

  // An explicit limit rather than the node's estimate. transferGameOwnership
  // pushes to an array the recipient has never been in, and the estimate came
  // back a few hundred gas short of what that costs — the transaction then
  // reverted having spent exactly its limit, which reads as a contract error
  // and is not one.
  await (await reg.transferGameOwnership(gameId, DEVELOPER, { gasLimit: 300_000 })).wait();

  const g = await reg.game(gameId);
  const ok = g.developer.toLowerCase() === DEVELOPER.toLowerCase();
  console.log(`\n  name       : ${g.gameName}`);
  console.log(`  website    : ${g.website}`);
  console.log(`  metadata   : ${g.metadataURI}`);
  console.log(`  developer  : ${g.developer}  ${ok ? "(Ledger 1)" : "(WRONG)"}`);
  console.log(`  hot key owns it: ${g.developer.toLowerCase() === dep.address.toLowerCase()}  (must be false)`);
  console.log(`  verification: ${g.verification}  (0 = none; a verifier sets this, not the developer)\n`);

  if (!ok) throw new Error("ownership did not land on the hardware wallet");
}

main().catch((e) => { console.error(e); process.exit(1); });
