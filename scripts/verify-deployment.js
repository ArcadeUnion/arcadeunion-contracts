/**
 * Reads a live deployment and checks it against what the design says it should be.
 * Read-only: no key, no gas, no transactions.
 *
 *   TOKEN=0x.. CONTROLLER=0x.. npx hardhat run scripts/verify-deployment.js --network fuji
 */
const { ethers } = require("hardhat");
const f = (v) => Number(ethers.formatEther(v)).toLocaleString("en-GB", { maximumFractionDigits: 6 });

let fails = 0;
function check(label, actual, expected) {
  const ok = String(actual).toLowerCase() === String(expected).toLowerCase();
  if (!ok) fails++;
  console.log(`  ${ok ? "[ ok ]" : "[FAIL]"} ${label.padEnd(34)} ${actual}`);
  if (!ok) console.log(`         expected: ${expected}`);
}

async function main() {
  const token = await ethers.getContractAt("ArcadeUnionToken", process.env.TOKEN);
  const ctrl  = await ethers.getContractAt("EmissionController", process.env.CONTROLLER);

  console.log(`\nToken      ${process.env.TOKEN}`);
  console.log(`Controller ${process.env.CONTROLLER}\n`);

  console.log("IDENTITY");
  check("name", await token.name(), "Arcade Union Token");
  check("symbol", await token.symbol(), "ARCU");
  check("decimals", await token.decimals(), 18n);
  check("cap", f(await token.cap()), "20,000,000,000");

  console.log("\nGENESIS STATE");
  const treasury = process.env.TREASURY_ADDRESS;
  check("total supply", f(await token.totalSupply()), "2,000,000,000");
  check("treasury balance", f(await token.balanceOf(treasury)), "2,000,000,000");

  console.log("\nROLES");
  const MINTER = await token.MINTER_ROLE();
  const ADMIN = await token.DEFAULT_ADMIN_ROLE();
  const deployer = (await ethers.getSigners())[0].address;
  check("admin is the admin wallet", await token.hasRole(ADMIN, process.env.ADMIN_ADDRESS), true);
  check("deployer has NO admin role", await token.hasRole(ADMIN, deployer), false);
  check("deployer has NO minter role", await token.hasRole(MINTER, deployer), false);
  const ctrlHasMinter = await token.hasRole(MINTER, process.env.CONTROLLER);
  console.log(`  ${ctrlHasMinter ? "[ ok ]" : "[todo]"} ${"controller has MINTER_ROLE".padEnd(34)} ${ctrlHasMinter}`);
  if (!ctrlHasMinter) console.log("         not yet granted — emission cannot start until it is");

  console.log("\nCONTROLLER WIRING");
  check("points at the token", await ctrl.token(), process.env.TOKEN);
  check("node rewards", await ctrl.nodeRewards(), process.env.NODE_REWARDS_ADDRESS);
  check("game rewards", await ctrl.gameRewards(), process.env.GAME_REWARDS_ADDRESS);
  check("ecosystem", await ctrl.ecosystem(), process.env.ECOSYSTEM_ADDRESS);
  // Compare RAW WEI, not a formatted string: JS Number cannot hold
  // 17996952198.994431748602096376 exactly and silently rounds it.
  check("schedule total (wei)", (await ctrl.TOTAL_EMISSION()).toString(),
        "17996952198994431748602096376");

  const genesis = await ctrl.genesis();
  const now = BigInt((await ethers.provider.getBlock("latest")).timestamp);
  const elapsed = now - genesis;
  console.log(`\nEMISSION CLOCK`);
  console.log(`  genesis    ${genesis}  (${new Date(Number(genesis) * 1000).toISOString()})`);
  console.log(`  elapsed    ${elapsed}s  (~${(Number(elapsed) / 60).toFixed(1)} min)`);
  console.log(`  accrued    ${f(await ctrl.cumulativeEmissionAt(now))} ARCU owed so far`);
  console.log(`  minted     ${f(await ctrl.totalEmitted())} ARCU`);

  const cap = await token.cap();
  const supply = await token.totalSupply();
  console.log(`\nCAP SAFETY`);
  console.log(`  supply ${f(supply)} of ${f(cap)} — headroom ${f(cap - supply)} ARCU`);

  console.log(fails === 0
    ? "\n  ALL CHECKS PASSED. The deployment matches the design.\n"
    : `\n  ${fails} CHECK(S) FAILED — investigate before going further.\n`);
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
