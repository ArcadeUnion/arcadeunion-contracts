const { ethers } = require("hardhat");
async function main(){
  const sale = await ethers.getContractAt("LicenceSale", process.env.SALE);
  const lic  = await ethers.getContractAt("FounderNodeLicence", process.env.LICENCE);
  const saleTotal = await sale.totalSold();
  const licMinted = await lic.saleMinted();
  console.log(`\n  sale.totalSold()      ${saleTotal}`);
  console.log(`  licence.saleMinted()  ${licMinted}`);
  console.log(`  ladder price now      $${await sale.priceUSD(saleTotal)}`);
  console.log(`  price it SHOULD be    $${await sale.priceUSD(licMinted)}`);
  if (saleTotal !== licMinted) {
    console.log(`\n  MISMATCH of ${licMinted - saleTotal} licences.`);
    console.log(`  The ladder is state inside the SALE contract, so replacing the sale`);
    console.log(`  resets the price while the licence pool keeps its issued count.`);
  }
}
main().catch(e=>{console.error(e.message);process.exitCode=1});
