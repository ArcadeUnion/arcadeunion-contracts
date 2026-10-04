/**
 * Deploy ArcadeMarketplace to an Arcade Union L1.
 *
 *   npx hardhat run scripts/deploy-marketplace.js --network arcadefuji
 *
 * Set NFT_FACTORY to reuse an existing royalty-capable GameNFTFactory instead of
 * deploying another one.
 *   npx hardhat run scripts/deploy-marketplace.js --network arcademainnet
 *
 * It settles in NATIVE ARCU, so there is no payment token to configure and
 * nothing to approve before a sale. The only wiring it needs is the two
 * factories, whose output it will accept without anyone having to allow each
 * collection by hand.
 *
 * WHO ADMINS IT
 *   Ledger 1, from the constructor, for the same reason the registry does: the
 *   alternative is a window in which a key on a laptop can set the fees and the
 *   recipient. Admin can change fees within the hard 10% cap, allow outside
 *   collections and block bad ones. Admin cannot touch a listing, move an item,
 *   or take the proceeds of a sale.
 *
 * WHERE THE PLATFORM FEE GOES
 *   The treasury Safe has no code on the L1 -- a Safe is a contract, and the
 *   one on the C-Chain does not exist at that address here. Naming it as the
 *   fee recipient would send every platform fee to an address nobody can spend
 *   from. So the recipient is Ledger 1 as well, which is an address with a key
 *   behind it on this chain, and is changeable later by admin.
 *
 * FEES: 2% burn, 3% platform, royalty on top, 10% cap over all three.
 *   GameNFT implements ERC-2981, so a creator who set a rate when they made
 *   their collection is paid out of that 10% before the seller. A collection
 *   created with no royalty splits 2/3/95.
 */
const { ethers, network } = require("hardhat");
const { assertChain } = require("./assert-chain");

const ADMIN = "0x0c1a9724943e6169146B8c4FcF7A1e70F5849FE4"; // Ledger 1, hardware
const PLATFORM_RECIPIENT = ADMIN;

const BURN_BPS = 200n;      // 2%
const PLATFORM_BPS = 300n;  // 3%

/**
 * The ERC-1155 factory already deployed on each chain. It is unchanged by this
 * release and is reused. A wrong address here would silently produce a
 * marketplace that refuses every item collection, so they are pinned rather
 * than discovered.
 */
const ITEMS_FACTORY = {
  arcademainnet: "0x4C6F6A6076f122d8EDF1072FB0184a188dC2D90C",
  arcadefuji:    "0x87129a9Ad244A696E0072797D5CB78E17Ed8e0eC",
  // The 20,000,000,000-genesis rehearsal on the local network.
  arcade20b:     "0xDDb9c9FE444C652CF178dDEca9455D9BA864a279",
};

/**
 * The ERC-721 factory is REDEPLOYED, not reused.
 *
 * GameNFT gained ERC-2981 so creators can be paid on resales, which changed its
 * constructor and therefore the factory that calls it. The old factories --
 * mainnet 0x1fCE2609..., Fuji 0x98b8b242... -- still exist and still work, but
 * every collection they make earns its creator nothing forever. Zero
 * collections had been created through either when this ran, so nothing is
 * stranded by moving; doing it later would have split collections across two
 * factories with no way to merge them.
 *
 * The old addresses are superseded, not deleted, and MAINNET_L1.md says so.
 */

async function main() {
  const name = network.name;
  const info = await assertChain(name);
  console.log(`\n  chain verified: ${info.network}, chainId ${info.chainId}`);
  console.log(`  genesis       : ${info.genesis}`);

  const itemsFactory = ITEMS_FACTORY[name];
  if (!itemsFactory) throw new Error(`no items factory recorded for network "${name}"`);

  // An address with no code would make every item listing fail at the first
  // isListable() call, so check before spending anything.
  const itemsCode = await ethers.provider.getCode(itemsFactory);
  if (itemsCode === "0x") throw new Error(`items factory ${itemsFactory} has no code on ${name}`);
  console.log(`  itemsFactory  : ${itemsFactory}  ${((itemsCode.length - 2) / 2).toLocaleString("en-GB")} bytes (reused)`);

  const [dep] = await ethers.getSigners();
  const bal = await ethers.provider.getBalance(dep.address);
  console.log(`  deployer      : ${dep.address}  ${ethers.formatEther(bal)} ARCU`);
  if (bal === 0n) throw new Error("deployer has no ARCU for gas");
  console.log(`  admin         : ${ADMIN} (Ledger 1)`);
  console.log(`  fees          : ${BURN_BPS} bps burn, ${PLATFORM_BPS} bps platform\n`);

  // The royalty-capable ERC-721 factory.
  //
  // REUSE ONE IF TOLD TO. Deploying unconditionally is how the rehearsal ended
  // up with two GameNFTFactory contracts on one chain -- deploy-arcade-mainnet.js
  // makes one, this made another, and the first was left with nothing pointing
  // at it. Harmless but wasteful, and a trap for whoever reads the address list
  // afterwards.
  let nftFactory = process.env.NFT_FACTORY;
  if (nftFactory) {
    const code = await ethers.provider.getCode(nftFactory);
    if (code === "0x") throw new Error(`NFT_FACTORY ${nftFactory} has no code on ${name}`);
    // It must be the royalty-capable one, or collections made through it earn
    // their creator nothing and the marketplace has nothing to read.
    const probe = await ethers.getContractAt("GameNFTFactory", nftFactory);
    try {
      await probe.collectionCount();
    } catch {
      throw new Error(`NFT_FACTORY ${nftFactory} does not look like a GameNFTFactory`);
    }
    console.log(`  GameNFTFactory     ${nftFactory}  ${((code.length - 2) / 2).toLocaleString("en-GB")} bytes (reused)`);
  } else {
    const NF = await ethers.getContractFactory("GameNFTFactory");
    const nf = await NF.deploy();
    await nf.waitForDeployment();
    nftFactory = await nf.getAddress();
    const nfCode = await ethers.provider.getCode(nftFactory);
    console.log(`  GameNFTFactory     ${nftFactory}  ${((nfCode.length - 2) / 2).toLocaleString("en-GB")} bytes (NEW)`);
  }

  const F = await ethers.getContractFactory("ArcadeMarketplace");
  const m = await F.deploy(ADMIN, PLATFORM_RECIPIENT, BURN_BPS, PLATFORM_BPS,
                           nftFactory, itemsFactory);
  await m.waitForDeployment();
  const addr = await m.getAddress();
  const code = await ethers.provider.getCode(addr);
  console.log(`  ArcadeMarketplace  ${addr}  ${((code.length - 2) / 2).toLocaleString("en-GB")} bytes`);

  // Prove what landed, rather than trusting the constructor arguments.
  const DEFAULT_ADMIN = "0x" + "00".repeat(32);
  const adminOk = await m.hasRole(DEFAULT_ADMIN, ADMIN);
  const deployerHasAdmin = await m.hasRole(DEFAULT_ADMIN, dep.address);

  console.log(`\n  admin is Ledger 1              : ${adminOk}`);
  console.log(`  admin is the deployer          : ${deployerHasAdmin}  (must be false)`);
  console.log(`  burnBps / platformBps          : ${await m.burnBps()} / ${await m.platformBps()}`);
  console.log(`  nftFactory wired               : ${await m.nftFactory()}`);
  console.log(`  itemsFactory wired             : ${await m.itemsFactory()}`);
  console.log(`  spent                          : ${ethers.formatEther(bal - await ethers.provider.getBalance(dep.address))} ARCU\n`);

  if (!adminOk || deployerHasAdmin) {
    throw new Error("admin did not land on the hardware wallet -- do not use this deployment");
  }

  console.log("  --- addresses ---");
  console.log(JSON.stringify({
    network: name, chainId: info.chainId,
    marketplace: addr, nftFactory, itemsFactory,
  }, null, 2));
}

main().catch((e) => { console.error(e); process.exit(1); });
