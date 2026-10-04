/**
 * Prove a marketplace deployment works on a real chain, not in a test harness.
 *
 *   MARKETPLACE=0x... NFT_FACTORY=0x... \
 *     npx hardhat run scripts/e2e-marketplace.js --network arcadefuji
 *
 * The unit tests already prove the logic. What they cannot prove is that THIS
 * deployment, on THIS chain, with the admin on a hardware wallet nobody is
 * holding right now, lets a stranger buy a thing and sends the money to the
 * right four places. So this does the whole round trip with real transactions
 * and checks the balances afterwards.
 *
 * It spends real gas and creates a real collection. It is for a testnet.
 */
const { ethers, network } = require("hardhat");
const { assertChain } = require("./assert-chain");

const ok = (b) => (b ? "OK  " : "FAIL");
let failures = 0;
function check(label, got, want) {
  const pass = String(got) === String(want);
  if (!pass) failures++;
  console.log(`  ${ok(pass)} ${label.padEnd(44)} ${got}${pass ? "" : `   expected ${want}`}`);
}

async function main() {
  const info = await assertChain(network.name);
  console.log(`\n  chain: ${info.network} (${info.chainId}), genesis ${info.genesis.slice(0, 18)}…\n`);

  const MARKET = process.env.MARKETPLACE;
  const NFT_FACTORY = process.env.NFT_FACTORY;
  if (!MARKET || !NFT_FACTORY) throw new Error("set MARKETPLACE and NFT_FACTORY");

  const [seller] = await ethers.getSigners();
  const market = await ethers.getContractAt("ArcadeMarketplace", MARKET);
  const factory = await ethers.getContractAt("GameNFTFactory", NFT_FACTORY);

  // A buyer and a royalty receiver that are nobody from this script's past, so
  // the balances afterwards cannot be confused with anything else.
  const buyer = ethers.Wallet.createRandom().connect(ethers.provider);
  const creator = ethers.Wallet.createRandom().connect(ethers.provider);
  const price = ethers.parseEther("10");
  const fund = ethers.parseEther("12");       // price plus room for gas

  console.log(`  seller : ${seller.address}`);
  console.log(`  buyer  : ${buyer.address}   (fresh)`);
  console.log(`  creator: ${creator.address}   (fresh, royalty receiver)\n`);

  await (await seller.sendTransaction({ to: buyer.address, value: fund })).wait();

  // --- a collection with a 5% creator royalty ---------------------------
  const r = await (await factory.createCollection(
    "E2E Drivers", "E2ED", "https://example.invalid/e2e/", 100n,
    seller.address, "Marketplace rehearsal", [creator.address, 500n]
  )).wait();
  const created = r.logs.map((l) => { try { return factory.interface.parseLog(l); } catch { return null; } })
                        .find((e) => e && e.name === "GameNFTCreated");
  const nft = await ethers.getContractAt("GameNFT", created.args.collection);
  console.log(`  collection: ${await nft.getAddress()}`);

  check("marketplace will list it, with no admin help", await market.isListable(await nft.getAddress()), true);
  check("collection reports ERC-2981", await nft.supportsInterface("0x2a55205a"), true);

  await (await nft.mint(seller.address)).wait();
  await (await nft.setApprovalForAll(MARKET, true)).wait();

  // --- list -------------------------------------------------------------
  const lr = await (await market.list(await nft.getAddress(), 1n, 1n, price)).wait();
  const listed = lr.logs.map((l) => { try { return market.interface.parseLog(l); } catch { return null; } })
                        .find((e) => e && e.name === "Listed");
  const id = listed.args.id;
  console.log(`  listing id: ${id}  at ${ethers.formatEther(price)} ARCU\n`);

  check("listing is fillable", await market.isFillable(id), true);
  check("item is still in the seller's wallet", await nft.ownerOf(1n), seller.address);

  const q = await market.quote(id);
  console.log(`\n  quote: burn ${ethers.formatEther(q.burned)} · royalty ${ethers.formatEther(q.royalty)}`
            + ` · platform ${ethers.formatEther(q.platform)} · seller ${ethers.formatEther(q.toSeller)}\n`);

  // --- buy --------------------------------------------------------------
  const DEAD = "0x000000000000000000000000000000000000dEaD";
  const platformRecipient = await market.platformRecipient();
  const before = {
    seller: await ethers.provider.getBalance(seller.address),
    creator: await ethers.provider.getBalance(creator.address),
    platform: await ethers.provider.getBalance(platformRecipient),
    dead: await ethers.provider.getBalance(DEAD),
    burned: await market.totalBurned(),
  };

  await (await market.connect(buyer).buy(id, { value: price })).wait();

  check("buyer now owns the item", await nft.ownerOf(1n), buyer.address);
  check("seller was paid", await ethers.provider.getBalance(seller.address) - before.seller, q.toSeller);
  check("creator royalty arrived", await ethers.provider.getBalance(creator.address) - before.creator, q.royalty);
  check("platform fee arrived", await ethers.provider.getBalance(platformRecipient) - before.platform, q.platform);
  check("burn reached the dead address", await ethers.provider.getBalance(DEAD) - before.dead, q.burned);
  check("totalBurned moved by the same", await market.totalBurned() - before.burned, q.burned);
  check("marketplace kept nothing", await ethers.provider.getBalance(MARKET), 0n);
  check("listing is gone", await market.isFillable(id), false);
  check("nothing is owed to anyone", await market.pending(seller.address), 0n);

  // --- the sum has to be the whole price --------------------------------
  check("the four shares add up to the price", q.burned + q.royalty + q.platform + q.toSeller, price);

  console.log(failures === 0
    ? "\n  all checks passed\n"
    : `\n  ${failures} CHECK(S) FAILED\n`);
  if (failures > 0) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
