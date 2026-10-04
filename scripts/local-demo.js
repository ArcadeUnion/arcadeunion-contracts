/**
 * Runs the whole 30-year emission schedule in about ten seconds, on a local
 * throwaway chain. Free, repeatable, and impossible to do on Fuji — you cannot
 * fast-forward a public testnet.
 *
 *   npx hardhat run scripts/local-demo.js
 */
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const f = (v) => Number(ethers.formatEther(v)).toLocaleString("en-GB",
  { maximumFractionDigits: 0 });
const YEAR = 365n * 24n * 60n * 60n;

async function main() {
  const [, admin, treasury, nodes, games, eco, randomPerson] = await ethers.getSigners();

  const Token = await ethers.getContractFactory("ArcadeUnionToken");
  const token = await Token.deploy(treasury.address, admin.address);
  const genesis = BigInt(await time.latest()) + 10n;
  const Ctrl = await ethers.getContractFactory("EmissionController");
  const ctrl = await Ctrl.deploy(await token.getAddress(), nodes.address,
    games.address, eco.address, genesis, admin.address);
  await token.connect(admin).grantRole(await token.MINTER_ROLE(), await ctrl.getAddress());

  const CAP = await token.cap();

  console.log("\nGENESIS");
  console.log(`  cap                 ${f(CAP)} ARCU`);
  console.log(`  treasury pre-mint   ${f(await token.balanceOf(treasury.address))} ARCU`);
  console.log(`  total supply        ${f(await token.totalSupply())} ARCU`);
  console.log(`  circulating         0 ARCU  (the pre-mint is treasury-held)`);

  console.log("\nYEAR-BY-YEAR, minted each year by a random account with no permissions");
  console.log("  " + "-".repeat(92));
  console.log("  " + "Yr".padStart(3) + "Emitted".padStart(16) + "Nodes".padStart(16) +
    "Games".padStart(16) + "Eco".padStart(16) + "Supply".padStart(16) + "% cap".padStart(9));
  console.log("  " + "-".repeat(92));

  let prevSupply = await token.totalSupply();
  for (let y = 1; y <= 30; y++) {
    await time.setNextBlockTimestamp(genesis + YEAR * BigInt(y));
    await ctrl.connect(randomPerson).mint();

    const supply = await token.totalSupply();
    const emitted = supply - prevSupply;
    prevSupply = supply;

    if (y <= 8 || y % 5 === 0 || y === 30) {
      console.log("  " + String(y).padStart(3) +
        f(emitted).padStart(16) +
        f(await token.balanceOf(nodes.address)).padStart(16) +
        f(await token.balanceOf(games.address)).padStart(16) +
        f(await token.balanceOf(eco.address)).padStart(16) +
        f(supply).padStart(16) +
        (Number(supply * 10000n / CAP) / 100).toFixed(2).padStart(8) + "%");
    }
    if (supply > CAP) throw new Error("CAP BREACHED");
  }
  console.log("  " + "-".repeat(92));
  console.log("  (node/games/eco columns are cumulative balances, not that year's share)");

  const supply = await token.totalSupply();
  console.log("\nAFTER 30 YEARS");
  console.log(`  total supply        ${f(supply)} ARCU`);
  console.log(`  cap                 ${f(CAP)} ARCU`);
  console.log(`  never minted        ${f(CAP - supply)} ARCU  <- by design, cap never reached`);

  await time.setNextBlockTimestamp(genesis + YEAR * 60n);
  try {
    await ctrl.mint();
    console.log("  PROBLEM: still mintable after the schedule ended");
  } catch {
    console.log(`  year 60: nothing further mintable. Emission is finished.`);
  }

  console.log("\nSANITY CHECKS");
  const n = await token.balanceOf(nodes.address);
  const g = await token.balanceOf(games.address);
  const e = await token.balanceOf(eco.address);
  const tot = n + g + e;
  console.log(`  node share    ${(Number(n * 10000n / tot) / 100).toFixed(2)}%  (target 66.67%)`);
  console.log(`  games share   ${(Number(g * 10000n / tot) / 100).toFixed(2)}%  (target 22.22%)`);
  console.log(`  eco share     ${(Number(e * 10000n / tot) / 100).toFixed(2)}%  (target 11.11%)`);
  console.log(`  as a share of the 20B cap: nodes ${(Number(n * 10000n / CAP) / 100).toFixed(1)}%, ` +
    `games ${(Number(g * 10000n / CAP) / 100).toFixed(1)}%, eco ${(Number(e * 10000n / CAP) / 100).toFixed(1)}%, ` +
    `treasury ${(Number((await token.balanceOf(treasury.address)) * 10000n / CAP) / 100).toFixed(1)}%`);
  console.log("\n  No real money was involved. Run it as often as you like.\n");
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
