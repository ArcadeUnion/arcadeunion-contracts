const { ethers } = require("hardhat");
const f = (v) => Number(ethers.formatEther(v)).toLocaleString("en-GB", { maximumFractionDigits: 4 });
async function main() {
  const token = await ethers.getContractAt("ArcadeUnionToken", process.env.TOKEN);
  const ctrl  = await ethers.getContractAt("EmissionController", process.env.CONTROLLER);
  const [n, g, e] = [await ctrl.nodeRewards(), await ctrl.gameRewards(), await ctrl.ecosystem()];
  const [bn, bg, be, bt] = [await token.balanceOf(n), await token.balanceOf(g),
                            await token.balanceOf(e), await token.balanceOf(process.env.TREASURY_ADDRESS)];
  const emitted = await ctrl.totalEmitted();
  const supply = await token.totalSupply();
  const now = BigInt((await ethers.provider.getBlock("latest")).timestamp);

  console.log(`\n  BALANCES`);
  console.log(`    treasury   ${f(bt).padStart(18)} ARCU   (genesis pre-mint)`);
  console.log(`    nodes      ${f(bn).padStart(18)} ARCU`);
  console.log(`    games      ${f(bg).padStart(18)} ARCU`);
  console.log(`    ecosystem  ${f(be).padStart(18)} ARCU`);
  if (emitted > 0n) {
    const tot = bn + bg + be;
    console.log(`\n  SPLIT ACHIEVED`);
    console.log(`    nodes      ${(Number(bn*10000n/tot)/100).toFixed(2)}%   target 66.67%`);
    console.log(`    games      ${(Number(bg*10000n/tot)/100).toFixed(2)}%   target 22.22%`);
    console.log(`    ecosystem  ${(Number(be*10000n/tot)/100).toFixed(2)}%   target 11.11%`);
    console.log(`    stranded   ${emitted - tot} wei`);
  }
  console.log(`\n  EMISSION`);
  console.log(`    minted so far  ${f(emitted).padStart(18)} ARCU`);
  console.log(`    owed right now ${f(await ctrl.mintable()).padStart(18)} ARCU`);
  console.log(`    elapsed        ${((Number(now - await ctrl.genesis()))/60).toFixed(1)} min since genesis`);
  console.log(`\n  SUPPLY  ${f(supply)} / 20,000,000,000 ARCU  (${(Number(supply*10000n/await token.cap())/100).toFixed(4)}% of cap)\n`);
}
main().catch(e => { console.error(e.message); process.exitCode = 1; });
