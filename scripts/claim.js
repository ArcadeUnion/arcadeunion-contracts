const { ethers } = require("hardhat");
const fs = require("fs");
const E = (v) => Number(ethers.formatEther(v)).toLocaleString("en-GB", { maximumFractionDigits: 2 });
async function main(){
  const dist = await ethers.getContractAt("RewardDistributor", process.env.DISTRIBUTOR);
  const token = await ethers.getContractAt("ArcadeUnionToken", process.env.ARCU_TOKEN);
  const [me] = await ethers.getSigners();
  const epoch = Number(await dist.currentEpoch());
  const data = JSON.parse(fs.readFileSync(`epochs/epoch-${epoch}.json`));
  const mine = data.entries.find(e => e.account.toLowerCase() === me.address.toLowerCase());
  if (!mine) { console.log("  nothing allocated to this account"); return; }

  const vf = await dist.vestedFraction();
  const [fl, fu] = await dist.claimable(me.address, mine.locked, mine.unlocked);
  const held = await token.balanceOf(process.env.DISTRIBUTOR);

  console.log(`\n  epoch            ${epoch}`);
  console.log(`  my allocation    locked ${E(mine.locked)}  unlocked ${E(mine.unlocked)}`);
  console.log(`  vested fraction  ${(Number(vf)/1e18*100).toFixed(2)}%`);
  console.log(`  claimable now    ${E(fl + fu)} ARCU`);
  console.log(`  distributor has  ${E(held)} ARCU`);
  if (fl + fu === 0n) { console.log(`\n  nothing claimable yet — the cliff has not passed.`); return; }
  if (fl + fu > held) {
    console.log(`\n  claimable exceeds the distributor's balance by ${E(fl+fu-held)} ARCU.`);
    console.log(`  The contract will revert rather than half-pay. Fund it, or claim earlier in the vest.`);
    return;
  }
  const before = await token.balanceOf(me.address);
  const rc = await (await dist.claim(mine.locked, mine.unlocked, mine.proof)).wait();
  const after = await token.balanceOf(me.address);
  console.log(`\n  tx ${rc.hash}  gas ${rc.gasUsed}`);
  console.log(`  received ${E(after - before)} ARCU`);
  console.log(`  lockedClaimed now ${E(await dist.lockedClaimed(me.address))}`);
  console.log(`  totalClaimed      ${E(await dist.totalClaimed())}`);
}
main().catch(e=>{console.error("  "+e.message);process.exitCode=1});
