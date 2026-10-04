const { ethers } = require("hardhat");
const E = v => Number(ethers.formatEther(v)).toLocaleString("en-GB",{maximumFractionDigits:2});
const U6 = v => Number(ethers.formatUnits(v,6)).toLocaleString("en-GB",{maximumFractionDigits:0});
async function main(){
  const arcu = await ethers.getContractAt("ArcadeUnionToken", process.env.ARCU_TOKEN);
  const usdc = await ethers.getContractAt("USDCARC", process.env.USDCARC_TOKEN);
  const [me] = await ethers.getSigners();
  const w = {
    "deployer (buyer)": me.address,
    "treasury": process.env.TREASURY_ADDRESS,
    "admin": process.env.ADMIN_ADDRESS,
  };
  console.log(`\n  ${"wallet".padEnd(20)}${"ARCU".padStart(18)}${"USDCARC".padStart(14)}${"AVAX".padStart(12)}`);
  console.log("  " + "-".repeat(64));
  for (const [n,a] of Object.entries(w)) {
    console.log(`  ${n.padEnd(20)}${E(await arcu.balanceOf(a)).padStart(18)}${U6(await usdc.balanceOf(a)).padStart(14)}${E(await ethers.provider.getBalance(a)).padStart(12)}`);
  }
  console.log("  " + "-".repeat(64));
  console.log(`  ARCU total supply: ${E(await arcu.totalSupply())}`);
}
main().catch(e=>{console.error(e.message);process.exitCode=1});
