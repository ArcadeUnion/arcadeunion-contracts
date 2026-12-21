/**
 * Deploys the 48-hour timelock that will hold DEFAULT_ADMIN_ROLE on the token.
 *
 *   SAFE=0x.. npx hardhat run scripts/deploy-timelock.js --network fuji
 *   SAFE=0x.. CONFIRM=yes npx hardhat run scripts/deploy-timelock.js --network avalanche
 *
 * This ONLY deploys. It does not touch the token, so running it changes
 * nothing about who controls ARCU — the handover is done from the Safe UI and
 * is described in arcade-network/docs/TIMELOCK_HANDOVER.md.
 *
 * DELAY_SECONDS can be lowered for a Fuji rehearsal. It cannot be lowered on
 * mainnet: a timelock whose delay is not 48 hours is not the thing that was
 * specified, and the whole point is that the number is not negotiable later.
 */
const { ethers, network } = require("hardhat");

const FORTY_EIGHT_HOURS = 172800;

async function main() {
  const safe = process.env.SAFE;
  if (!ethers.isAddress(safe)) throw new Error("Set SAFE to the treasury Safe address.");
  if (safe !== ethers.getAddress(safe)) {
    throw new Error(`SAFE is not checksummed. Did you retype it?\n       meant: ${ethers.getAddress(safe)}`);
  }

  const live = network.config.chainId === 43114;
  const delay = Number(process.env.DELAY_SECONDS || FORTY_EIGHT_HOURS);
  if (live && delay !== FORTY_EIGHT_HOURS) {
    throw new Error("On mainnet the delay is 48 hours. Nothing else is this contract.");
  }
  if (live && process.env.CONFIRM !== "yes") {
    throw new Error("Mainnet deploy. Re-run with CONFIRM=yes when you mean it.");
  }

  // A Safe is a CONTRACT. If this address has no code on THIS chain, every
  // signature it would ever give is imaginary — and handing admin to a
  // timelock whose only proposer cannot act is the one irreversible mistake
  // available here. The same address holds a Safe on C-Chain and nothing at
  // all on the Arcade Union L1; that is exactly how this goes wrong.
  const code = await ethers.provider.getCode(safe);
  if (code === "0x") {
    throw new Error(
      `${safe} has NO CODE on chain ${network.config.chainId}.\n` +
      `       A Safe is a contract and it does not exist here. Stop.`);
  }

  const [deployer] = await ethers.getSigners();
  const bal = await ethers.provider.getBalance(deployer.address);
  console.log(`\n  network   : ${network.name} (chainId ${network.config.chainId})`);
  console.log(`  deployer  : ${deployer.address}  ${ethers.formatEther(bal)} AVAX`);
  console.log(`  safe      : ${safe}  (${(code.length - 2) / 2} bytes of code)`);
  console.log(`  delay     : ${delay}s  (${(delay / 3600).toFixed(1)} hours)`);
  if (bal === 0n) throw new Error("Deployer has no AVAX for gas.");

  const Lock = await ethers.getContractFactory("ArcadeUnionTimelock");
  // admin = address(0): self-administered. Any other value is a key that can
  // make itself a proposer, which is a way round the delay wearing its hat.
  const lock = await Lock.deploy(delay, [safe], [safe], ethers.ZeroAddress);
  await lock.waitForDeployment();
  const addr = await lock.getAddress();
  console.log(`\n  timelock  : ${addr}`);

  // READ IT BACK FROM THE CHAIN. Constructor arguments are what you meant;
  // storage is what you got.
  console.log("\n  verifying, from storage rather than from the arguments…");
  const checks = [];
  checks.push(["delay is as asked", Number(await lock.getMinDelay()) === delay]);
  for (const role of ["PROPOSER_ROLE", "CANCELLER_ROLE", "EXECUTOR_ROLE"]) {
    checks.push([`safe holds ${role}`, await lock.hasRole(await lock[role](), safe)]);
  }
  const TL_ADMIN = await lock.DEFAULT_ADMIN_ROLE();
  checks.push(["no admin backdoor on the timelock", !(await lock.hasRole(TL_ADMIN, deployer.address))]);
  checks.push(["timelock administers itself", await lock.hasRole(TL_ADMIN, addr)]);

  let bad = 0;
  for (const [what, ok] of checks) {
    console.log(`    ${ok ? "OK  " : "FAIL"}  ${what}`);
    if (!ok) bad++;
  }
  if (bad) throw new Error(`${bad} check(s) failed. Do NOT hand this contract anything.`);

  console.log(`\n  Deployed and verified. NOTHING has been handed over yet —`);
  console.log(`  the token's admin is still the Safe.`);
  console.log(`\n  Next: arcade-network/docs/TIMELOCK_HANDOVER.md`);
  console.log(`  Check state at any point with:`);
  console.log(`    TOKEN=0x.. LOCK=${addr} npx hardhat run scripts/check-custody.js --network ${network.name}\n`);
}

main().catch((e) => { console.error(e.message || e); process.exitCode = 1; });
