/**
 * Redeploys LicenceSale only, reusing the existing licence, ARCU and USDCARC.
 * Grants MINTER_ROLE to the new sale and REVOKES it from the old one, so only
 * one contract can ever mint from the 10,000 sale pool.
 *
 *   OLD_SALE=0x.. npx hardhat run scripts/redeploy-sale.js --network fuji
 */
const { ethers, network } = require("hardhat");

const addr = (n) => {
  const v = (process.env[n] || "").trim();
  if (!ethers.isAddress(v)) throw new Error(`${n} missing or invalid`);
  return ethers.getAddress(v);
};

async function main() {
  if (network.config.chainId !== 43113) throw new Error("testnet only");
  const [deployer] = await ethers.getSigners();
  const k = (process.env.ADMIN_PRIVATE_KEY || "").trim();
  const admin = new ethers.Wallet(k.startsWith("0x") ? k : `0x${k}`, ethers.provider);

  const licenceAddr = addr("LICENCE");
  const oldSale = process.env.OLD_SALE && ethers.isAddress(process.env.OLD_SALE)
    ? ethers.getAddress(process.env.OLD_SALE) : null;

  const licence = await ethers.getContractAt("FounderNodeLicence", licenceAddr);
  const MINTER = await licence.MINTER_ROLE();

  console.log(`  licence   ${licenceAddr}`);
  console.log(`  admin     ${admin.address}`);
  console.log(`  sold so far on this licence: ${await licence.saleMinted()}\n`);

  const sale = await (await ethers.getContractFactory("LicenceSale")).deploy(
    licenceAddr, addr("ARCU_TOKEN"), addr("USDCARC_TOKEN"),
    addr("TREASURY_ADDRESS"), addr("ECOSYSTEM_ADDRESS"), addr("ADMIN_ADDRESS"));
  await sale.waitForDeployment();
  const saleAddr = await sale.getAddress();
  console.log(`  new LicenceSale : ${saleAddr}`);
  console.log(`  MAX_PER_TX      : ${await sale.MAX_PER_TX()}\n`);

  await (await licence.connect(admin).grantRole(MINTER, saleAddr)).wait();
  console.log(`  MINTER_ROLE granted to the new sale`);

  if (oldSale) {
    if (await licence.hasRole(MINTER, oldSale)) {
      await (await licence.connect(admin).revokeRole(MINTER, oldSale)).wait();
      console.log(`  MINTER_ROLE revoked from the old sale ${oldSale}`);
    } else {
      console.log(`  old sale ${oldSale} did not hold MINTER_ROLE on this licence`);
    }
  }

  await (await sale.connect(admin).setArcuPerUsd(ethers.parseEther("1000"))).wait();
  console.log(`  arcuPerUsd set to 1000e18\n`);

  console.log(`  minters on this licence now:`);
  console.log(`    new sale ${saleAddr}: ${await licence.hasRole(MINTER, saleAddr)}`);
  if (oldSale) console.log(`    old sale ${oldSale}: ${await licence.hasRole(MINTER, oldSale)}`);
  console.log(`\n  SALE=${saleAddr}`);
}
main().catch(e => { console.error(`\nERROR: ${e.message}\n`); process.exitCode = 1; });
