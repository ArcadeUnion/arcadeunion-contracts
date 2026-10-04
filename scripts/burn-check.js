const { ethers } = require("hardhat");
const E = v => Number(ethers.formatEther(v)).toLocaleString("en-GB",{maximumFractionDigits:2});
async function main(){
  const arcu = await ethers.getContractAt("ArcadeUnionToken", process.env.ARCU_TOKEN);
  const sale = await ethers.getContractAt("LicenceSale", process.env.SALE);
  const ctrl = await ethers.getContractAt("EmissionController", process.env.CONTROLLER);

  const supply  = await arcu.totalSupply();
  const premint = await arcu.GENESIS_TREASURY_MINT();
  const emitted = await ctrl.totalEmitted();
  // Burns are recorded per sale contract. Superseded sales still hold their own
  // historical totals, so a reconciliation that only reads the current sale will
  // appear short by whatever the earlier ones destroyed.
  const PAST_SALES = (process.env.PAST_SALES || "").split(",").map(a => a.trim()).filter(Boolean);
  let burned = await sale.totalArcuBurned();
  const breakdown = [[process.env.SALE, burned]];
  for (const a of PAST_SALES) {
    const old = await ethers.getContractAt("LicenceSale", a);
    const b = await old.totalArcuBurned();
    burned += b;
    breakdown.push([a, b]);
  }
  const cap     = await arcu.cap();

  console.log(`\n  genesis pre-mint      ${E(premint).padStart(20)}`);
  console.log(`  + emitted so far      ${E(emitted).padStart(20)}`);
  console.log(`  - burned by the sale  ${E(burned).padStart(20)}`);
  console.log("  " + "-".repeat(42));
  console.log(`  = expected supply     ${E(premint + emitted - burned).padStart(20)}`);
  console.log(`    actual supply       ${E(supply).padStart(20)}`);
  const ok = supply === premint + emitted - burned;
  console.log(`\n  reconciles exactly: ${ok ? "YES" : "NO — investigate"}`);
  console.log(`\n  burn breakdown by sale contract:`);
  for (const [a, b] of breakdown) console.log(`    ${a}  ${E(b).padStart(14)} ARCU`);
  console.log(`\n  sale holds ${E(await arcu.balanceOf(process.env.SALE))} ARCU (must be 0 — burned, not hoarded)`);
  console.log(`  headroom to cap: ${E(cap - supply)} ARCU\n`);
  console.log(`  licences sold: ${await sale.totalSold()}`);
  console.log(`  ladder now at: $${await sale.priceUSD(await sale.totalSold())}`);
}
main().catch(e=>{console.error(e.message);process.exitCode=1});
