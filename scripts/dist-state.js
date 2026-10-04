const { ethers } = require("hardhat");
const E = v => Number(ethers.formatEther(v)).toLocaleString("en-GB",{maximumFractionDigits:2});
async function main(){
  const d = await ethers.getContractAt("RewardDistributor", process.env.DISTRIBUTOR);
  const t = await ethers.getContractAt("ArcadeUnionToken", process.env.ARCU_TOKEN);
  const [me] = await ethers.getSigners();
  const blk = await ethers.provider.getBlock("latest");
  console.log(`\n  block ${blk.number} @ ${new Date(blk.timestamp*1000).toISOString()}`);
  console.log(`  vested fraction     ${(Number(await d.vestedFraction())/1e18*100).toFixed(2)}%`);
  console.log(`  totalClaimed        ${E(await d.totalClaimed())} ARCU`);
  console.log(`  lockedClaimed(me)   ${E(await d.lockedClaimed(me.address))} ARCU`);
  console.log(`  distributor balance ${E(await t.balanceOf(process.env.DISTRIBUTOR))} ARCU`);
  console.log(`  my ARCU balance     ${E(await t.balanceOf(me.address))} ARCU`);
  // Reconcile against ACTUAL inflows rather than a hardcoded figure — the old
  // version assumed 5,000,000 and reported a false mismatch after a top-up.
  const inLogs = await t.queryFilter(t.filters.Transfer(null, process.env.DISTRIBUTOR), 0, "latest");
  const funded = inLogs.reduce((s, l) => s + l.args.value, 0n);
  const held = await t.balanceOf(process.env.DISTRIBUTOR);
  const out = funded - held;
  const claimed = await d.totalClaimed();
  console.log(`\n  funded in ${inLogs.length} transfer(s): ${E(funded)} ARCU`);
  console.log(`  now holds ${E(held)}  =>  paid out ${E(out)}`);
  console.log(`  totalClaimed says ${E(claimed)}`);
  console.log(`  reconciles: ${out === claimed ? "YES" : "NO"}`);
}
main().catch(e=>{console.error(e.message);process.exitCode=1});
