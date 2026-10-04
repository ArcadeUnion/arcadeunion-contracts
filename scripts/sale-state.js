const { ethers } = require("hardhat");
const U6 = v => Number(ethers.formatUnits(v,6)).toLocaleString("en-GB",{maximumFractionDigits:2});
async function main(){
  const sale = await ethers.getContractAt("LicenceSale", process.env.SALE);
  const lic  = await ethers.getContractAt("FounderNodeLicence", process.env.LICENCE);
  const usdc = await ethers.getContractAt("USDCARC", process.env.USDCARC_TOKEN);
  const [me] = await ethers.getSigners();
  console.log(`  licences sold      ${await sale.totalSold()} of ${await lic.SALE_SUPPLY()}`);
  console.log(`  reserve minted     ${await lic.reservedMinted()} of ${await lic.RESERVED_SUPPLY()}`);
  console.log(`  giveaway minted    ${await lic.giveawayMinted()} of ${await lic.GIVEAWAY_SUPPLY()}`);
  console.log(`  next rung          $${await sale.priceUSD(await sale.totalSold())}`);
  console.log(`  USDC in sale       ${U6(await usdc.balanceOf(process.env.SALE))} USDCARC`);
  console.log(`  drawable now       ${U6(await sale.drawableNow())} USDCARC`);
  console.log(`  ARCU burned total  ${ethers.formatEther(await sale.totalArcuBurned())}`);
  console.log(`  deployer holds     ${await lic.balanceOf(me.address)} licences, ${U6(await usdc.balanceOf(me.address))} USDCARC`);
  console.log(`  sale paused        ${await sale.paused()}`);
}
main().catch(e=>{console.error(e.message);process.exitCode=1});
