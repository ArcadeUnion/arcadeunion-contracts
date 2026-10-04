/**
 * Deploy the NFT and item factories to Arcade Union Network and prove them
 * end to end — a character NFT and a Pixel Racers inventory, gas paid in ARCU.
 *
 *   npx hardhat run scripts/deploy-arcade-nft-items.js --network arcadeunion
 */
const { ethers } = require("hardhat");

const ev = (c, r, n) => r.logs.map((l) => { try { return c.interface.parseLog(l); } catch { return null; } })
                             .find((e) => e && e.name === n);

async function main() {
  const [dep] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  if (net.chainId !== 242424n) throw new Error(`expected chain 242424, got ${net.chainId}`);
  const before = await ethers.provider.getBalance(dep.address);
  console.log(`  chain ${net.chainId}  deployer ${dep.address}\n`);

  // --- NFT collection -----------------------------------------------------
  const nf = await (await ethers.getContractFactory("GameNFTFactory")).deploy();
  await nf.waitForDeployment();
  console.log(`  GameNFTFactory    ${await nf.getAddress()}`);

  let r = await (await nf.createCollection(
    "Pixel Racers Drivers", "DRIVER", "https://pixelracers.example/driver/",
    10_000n, dep.address, "Pixel Racers", [dep.address, 500n])).wait();
  const nftAddr = ev(nf, r, "GameNFTCreated").args.collection;
  const nft = await ethers.getContractAt("GameNFT", nftAddr);
  await (await nft.mintBatch(dep.address, 3)).wait();
  console.log(`  GameNFT           ${nftAddr}`);
  console.log(`    ${await nft.name()} (${await nft.symbol()})  ${await nft.totalSupply()}/${await nft.maxSupply()} minted`);
  console.log(`    tokenURI(1)     ${await nft.tokenURI(1)}`);

  // --- ERC-1155 items -----------------------------------------------------
  const itf = await (await ethers.getContractFactory("GameItemsFactory")).deploy();
  await itf.waitForDeployment();
  console.log(`\n  GameItemsFactory  ${await itf.getAddress()}`);

  r = await (await itf.createCollection(
    "Pixel Racers Items", "https://pixelracers.example/item/{id}.json",
    dep.address, "Pixel Racers")).wait();
  const itemsAddr = ev(itf, r, "GameItemsCreated").args.collection;
  const items = await ethers.getContractAt("GameItems1155", itemsAddr);

  await (await items.setItemCap(4, 100n)).wait();                       // Legendary Car
  const mb = await (await items.mintBatch(dep.address, [1, 2, 3, 4], [400n, 12n, 1n, 1n])).wait();
  console.log(`  GameItems1155     ${itemsAddr}`);
  const names = { 1: "Basic Car", 2: "Turbo", 3: "Racing Helmet", 4: "Legendary Car" };
  for (const id of [1, 2, 3, 4]) {
    const cap = await items.itemCap(id);
    console.log(`    ${id} ${names[id].padEnd(15)} balance ${String(await items.balanceOf(dep.address, id)).padStart(4)}` +
                `  cap ${cap === 0n ? "uncapped" : cap}`);
  }
  console.log(`    mintBatch gas   ${mb.gasUsed}`);

  const spent = before - (await ethers.provider.getBalance(dep.address));
  console.log(`\n  total ARCU spent: ${ethers.formatEther(spent)}`);
}
main().catch((e) => { console.error("ERROR:", e.message); process.exitCode = 1; });
