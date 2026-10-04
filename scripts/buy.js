/**
 * Buys licences on the live sale, from the deployer — an account with no roles.
 *   QTY=5 npx hardhat run scripts/buy.js --network fuji
 */
const { ethers } = require("hardhat");
const U6 = (v) => Number(ethers.formatUnits(v, 6)).toLocaleString("en-GB", {maximumFractionDigits:2});
const E18 = (v) => Number(ethers.formatEther(v)).toLocaleString("en-GB", {maximumFractionDigits:2});

async function main() {
  const qty = Number(process.env.QTY || 1);
  const [me] = await ethers.getSigners();
  const sale = await ethers.getContractAt("LicenceSale", process.env.SALE);
  const lic  = await ethers.getContractAt("FounderNodeLicence", process.env.LICENCE);
  const usdc = await ethers.getContractAt("USDCARC", process.env.USDCARC_TOKEN);
  const arcu = await ethers.getContractAt("ArcadeUnionToken", process.env.ARCU_TOKEN);

  const sold = await sale.totalSold();
  const [usdcDue, arcuDue, total] = await sale.quote(qty);
  console.log(`\n  buyer            ${me.address}`);
  console.log(`  sold so far      ${sold}`);
  console.log(`  next rung        $${await sale.priceUSD(sold)}`);
  console.log(`  buying           ${qty} licence(s)`);
  console.log(`  ladder value     $${U6(total)}`);
  console.log(`  USDC due         ${U6(usdcDue)} USDCARC`);
  console.log(`  ARCU due (burn)  ${E18(arcuDue)} ARCU\n`);

  const allowance = await usdc.allowance(me.address, process.env.SALE);
  if (allowance < usdcDue) {
    console.log("  approving USDCARC...");
    await (await usdc.approve(process.env.SALE, ethers.MaxUint256)).wait();
  }
  if (arcuDue > 0n) {
    const aA = await arcu.allowance(me.address, process.env.SALE);
    if (aA < arcuDue) { console.log("  approving ARCU..."); await (await arcu.approve(process.env.SALE, ethers.MaxUint256)).wait(); }
  }

  const supplyBefore = await arcu.totalSupply();
  const tx = await sale.buy(qty, usdcDue, arcuDue);
  console.log(`  tx: ${tx.hash}`);
  const rc = await tx.wait();
  console.log(`  mined in block ${rc.blockNumber}, gas ${rc.gasUsed}\n`);

  console.log(`  licences owned   ${await lic.balanceOf(me.address)}`);
  console.log(`  total sold now   ${await sale.totalSold()}`);
  console.log(`  next rung now    $${await sale.priceUSD(await sale.totalSold())}`);
  console.log(`  sale USDC held   ${U6(await usdc.balanceOf(process.env.SALE))} USDCARC`);
  console.log(`  drawable now     ${U6(await sale.drawableNow())} USDCARC  (min $5,000 or 20% of period revenue)`);
  if (arcuDue > 0n) {
    const burned = supplyBefore - (await arcu.totalSupply());
    console.log(`  ARCU burned      ${E18(burned)}  (supply fell: ${burned === arcuDue ? "confirmed" : "MISMATCH"})`);
  }
  console.log(`  total ARCU burnt ${E18(await sale.totalArcuBurned())}\n`);
}
main().catch(e => { console.error(e.message); process.exitCode = 1; });
