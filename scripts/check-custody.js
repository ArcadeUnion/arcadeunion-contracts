/**
 * Who controls the token, right now, read from the chain.
 *
 *   TOKEN=0x.. LOCK=0x.. SAFE=0x.. npx hardhat run scripts/check-custody.js --network avalanche
 *
 * Read-only. Run it before the handover, BETWEEN the grant and the renounce,
 * and after — the middle one is the one that matters, because the overlap
 * where both the Safe and the timelock hold admin is the only moment the
 * mistake is still reversible.
 */
const { ethers, network } = require("hardhat");

const NAME = { stage0: "Safe holds admin directly — no delay on anything",
               stage1: "BOTH hold admin — the overlap. Safe to renounce from here",
               stage2: "Timelock alone holds admin — the delay is live",
               broken: "NOBODY holds admin. The token can never grant MINTER_ROLE again" };

async function main() {
  const token = await ethers.getContractAt("ArcadeUnionToken", process.env.TOKEN);
  const ADMIN = await token.DEFAULT_ADMIN_ROLE();
  const MINTER = await token.MINTER_ROLE();
  const safe = process.env.SAFE && ethers.getAddress(process.env.SAFE);
  const lock = process.env.LOCK && ethers.getAddress(process.env.LOCK);

  console.log(`\n  chain      : ${network.name} (${network.config.chainId})`);
  console.log(`  token      : ${await token.getAddress()}`);
  console.log(`  supply     : ${ethers.formatEther(await token.totalSupply())} of ${ethers.formatEther(await token.MAX_SUPPLY())} ARCU`);
  console.log(`  mintable   : ${ethers.formatEther((await token.MAX_SUPPLY()) - (await token.totalSupply()))} ARCU still under the cap`);

  const safeAdmin = safe ? await token.hasRole(ADMIN, safe) : false;
  const lockAdmin = lock ? await token.hasRole(ADMIN, lock) : false;
  console.log(`\n  DEFAULT_ADMIN_ROLE`);
  if (safe) console.log(`    safe     ${safeAdmin ? "YES" : "no "}  ${safe}`);
  if (lock) console.log(`    timelock ${lockAdmin ? "YES" : "no "}  ${lock}`);

  console.log(`\n  MINTER_ROLE`);
  for (const [who, addr] of [["safe", safe], ["timelock", lock]].filter(([, a]) => a)) {
    console.log(`    ${who.padEnd(8)} ${(await token.hasRole(MINTER, addr)) ? "YES" : "no "}  ${addr}`);
  }

  let stage = "stage0";
  if (safeAdmin && lockAdmin) stage = "stage1";
  else if (!safeAdmin && lockAdmin) stage = "stage2";
  else if (!safeAdmin && !lockAdmin) stage = "broken";
  console.log(`\n  ${stage === "broken" ? "!!" : "=>"} ${NAME[stage]}`);

  if (lock) {
    const tl = await ethers.getContractAt("ArcadeUnionTimelock", lock);
    const d = Number(await tl.getMinDelay());
    console.log(`\n  timelock delay : ${d}s (${(d / 3600).toFixed(1)}h)`);
    if (safe) {
      for (const r of ["PROPOSER_ROLE", "CANCELLER_ROLE", "EXECUTOR_ROLE"]) {
        console.log(`    safe ${r.padEnd(16)} ${(await tl.hasRole(await tl[r](), safe)) ? "YES" : "no"}`);
      }
    }
    // A timelock that cannot be driven is a brick with a countdown on it.
    if (lockAdmin && safe && !(await tl.hasRole(await tl.PROPOSER_ROLE(), safe))) {
      console.log(`\n  !! The timelock holds admin and the Safe CANNOT propose to it.`);
    }
  }
  console.log("");
}

main().catch((e) => { console.error(e.message || e); process.exitCode = 1; });
