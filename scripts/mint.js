/**
 * Calls mint() on the EmissionController from the DEPLOYER account, which holds
 * no roles whatsoever. That is the point: emission is permissionless.
 *
 *   TOKEN=0x.. CONTROLLER=0x.. npx hardhat run scripts/mint.js --network fuji
 */
const { ethers } = require("hardhat");
const f = (v) => Number(ethers.formatEther(v)).toLocaleString("en-GB", { maximumFractionDigits: 4 });

async function main() {
  const token = await ethers.getContractAt("ArcadeUnionToken", process.env.TOKEN);
  const ctrl = await ethers.getContractAt("EmissionController", process.env.CONTROLLER);
  const [caller] = await ethers.getSigners();

  const MINTER = await token.MINTER_ROLE();
  const ADMIN = await token.DEFAULT_ADMIN_ROLE();
  console.log(`\n  caller ${caller.address}`);
  console.log(`  holds MINTER_ROLE: ${await token.hasRole(MINTER, caller.address)}`);
  console.log(`  holds admin role : ${await token.hasRole(ADMIN, caller.address)}`);
  console.log(`  ...and can still call mint(). That is by design.\n`);

  const owed = await ctrl.mintable();
  console.log(`  mintable: ${f(owed)} ARCU`);
  if (owed === 0n) { console.log(`  nothing owed yet — wait a little longer.\n`); return; }

  const before = {
    nodes: await token.balanceOf(await ctrl.nodeRewards()),
    games: await token.balanceOf(await ctrl.gameRewards()),
    eco: await token.balanceOf(await ctrl.ecosystem()),
  };

  const tx = await ctrl.mint();
  console.log(`  tx: ${tx.hash}`);
  const rc = await tx.wait();
  console.log(`  mined in block ${rc.blockNumber}, gas ${rc.gasUsed}\n`);

  const dN = (await token.balanceOf(await ctrl.nodeRewards())) - before.nodes;
  const dG = (await token.balanceOf(await ctrl.gameRewards())) - before.games;
  const dE = (await token.balanceOf(await ctrl.ecosystem())) - before.eco;
  const tot = dN + dG + dE;

  console.log(`  nodes     +${f(dN).padStart(14)} ARCU  ${(Number(dN * 10000n / tot) / 100).toFixed(2)}%  (target 66.67%)`);
  console.log(`  games     +${f(dG).padStart(14)} ARCU  ${(Number(dG * 10000n / tot) / 100).toFixed(2)}%  (target 22.22%)`);
  console.log(`  ecosystem +${f(dE).padStart(14)} ARCU  ${(Number(dE * 10000n / tot) / 100).toFixed(2)}%  (target 11.11%)`);
  console.log(`  ---------------------------------`);
  console.log(`  total     +${f(tot).padStart(14)} ARCU   (nothing stranded: ${tot === owed ? "confirmed" : "MISMATCH"})`);
  console.log(`\n  total supply now ${f(await token.totalSupply())} of 20,000,000,000 ARCU\n`);
}
main().catch((e) => { console.error(e.message); process.exitCode = 1; });
