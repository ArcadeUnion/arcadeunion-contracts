/**
 * The full timelock handover, start to finish, on a TESTNET.
 *
 *   TOKEN=0x.. npx hardhat run scripts/rehearse-timelock.js --network fuji
 *
 * Runs the exact sequence TIMELOCK_HANDOVER.md describes — deploy, grant,
 * verify the overlap, renounce, schedule, wait, execute — and refuses to run
 * anywhere that could matter. The point is not that the unit tests pass; it is
 * that the ORDER works against a real chain, with real receipts, and that the
 * scripts and the checker say what they are supposed to say at each stage.
 *
 * What it does NOT rehearse: a Safe driving the timelock. Here the admin is an
 * EOA. The confirm-confirm-execute flow, and whether the Safe UI will encode
 * schedule() and execute() calldata at all, is a separate dress rehearsal and
 * is the part most likely to surprise.
 */
const { ethers, network } = require("hardhat");

const DELAY = 120;                      // seconds — testnet only
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (s) => console.log(s);

/**
 * Read a role until the chain agrees with itself.
 *
 * FOUND BY RUNNING THIS, 6 Oct 2026: an eth_call made immediately after a
 * transaction was mined came back with the PRE-transaction answer. The
 * renounce had landed — the very next call, which tried to use the role,
 * reverted exactly as it should — but the read-back printed `true` for a role
 * that no longer existed. Public RPC is a load balancer over many nodes and
 * `.wait()` only promises that ONE of them has the block.
 *
 * That matters here more than anywhere: the overlap check between the grant
 * and the renounce is the last moment a mistake is reversible, and a read that
 * can be a block behind is not a check. So: poll until the answer is stable
 * across repeated calls, and fail loudly rather than guess.
 */
async function roleSettles(contract, role, who, want, tries = 12) {
  for (let i = 0; i < tries; i++) {
    const a = await contract.hasRole(role, who);
    await sleep(1500);
    const b = await contract.hasRole(role, who);
    if (a === b && a === want) return true;
  }
  return false;
}

async function main() {
  if (network.config.chainId === 43114) {
    throw new Error("This is a rehearsal. Never on mainnet.");
  }
  const tokenAddr = ethers.getAddress(process.env.TOKEN);
  const token = await ethers.getContractAt("ArcadeUnionToken", tokenAddr);
  const ADMIN = await token.DEFAULT_ADMIN_ROLE();
  const MINTER = await token.MINTER_ROLE();

  const raw = (process.env.ADMIN_PRIVATE_KEY || "").trim();
  if (!raw) throw new Error("ADMIN_PRIVATE_KEY not set in .env");
  const admin = new ethers.Wallet(raw.startsWith("0x") ? raw : `0x${raw}`, ethers.provider);
  const [deployer] = await ethers.getSigners();

  say(`\n  chain    : ${network.name} (${network.config.chainId})`);
  say(`  token    : ${tokenAddr}`);
  say(`  admin    : ${admin.address}`);
  if (!(await token.hasRole(ADMIN, admin.address))) {
    throw new Error("That account does not hold DEFAULT_ADMIN_ROLE. Nothing to hand over.");
  }

  // ---- 1. deploy -------------------------------------------------------
  say(`\n  1. deploying the timelock (delay ${DELAY}s, proposer/executor = admin)…`);
  const Lock = await ethers.getContractFactory("ArcadeUnionTimelock", deployer);
  const lock = await Lock.deploy(DELAY, [admin.address], [admin.address], ethers.ZeroAddress);
  await lock.waitForDeployment();
  const lockAddr = await lock.getAddress();
  say(`     ${lockAddr}`);

  // ---- 2. grant FIRST --------------------------------------------------
  say(`\n  2. granting DEFAULT_ADMIN_ROLE to the timelock…`);
  await (await token.connect(admin).grantRole(ADMIN, lockAddr)).wait();

  // ---- 3. the overlap, verified on-chain -------------------------------
  // Both of these are polled until stable. An immediate read here can be a
  // block behind, and this is the gate in front of the irreversible step.
  const lockHas = await roleSettles(token, ADMIN, lockAddr, true);
  const eoaHas = await roleSettles(token, ADMIN, admin.address, true);
  say(`\n  3. overlap check — both hold admin: ${lockHas && eoaHas ? "YES" : "NO"}`);
  if (!(lockHas && eoaHas)) throw new Error("The overlap is not there. STOP — do not renounce.");

  // ---- 4. only now renounce -------------------------------------------
  say(`\n  4. renouncing the EOA's admin…`);
  await (await token.connect(admin).renounceRole(ADMIN, admin.address)).wait();
  const gone = await roleSettles(token, ADMIN, admin.address, false);
  say(`     EOA admin gone, confirmed by repeated reads: ${gone}`);
  if (!gone) throw new Error("The renounce has not settled. Do not proceed on this reading.");
  say(`     lock admin: ${await token.hasRole(ADMIN, lockAddr)}`);

  // The EOA must now be unable to touch roles directly. If this does NOT
  // revert, the handover did not happen and everything after is theatre.
  const victim = ethers.Wallet.createRandom().address;
  let blocked = false;
  try { await token.connect(admin).grantRole(MINTER, victim); }
  catch { blocked = true; }
  say(`\n  5. direct grantRole from the old admin now reverts: ${blocked}`);
  if (!blocked) throw new Error("The old admin can still grant roles. The handover failed.");

  // ---- 6. schedule, wait, execute --------------------------------------
  const data = token.interface.encodeFunctionData("grantRole", [MINTER, victim]);
  say(`\n  6. scheduling grantRole(MINTER_ROLE, ${victim})…`);
  await (await lock.connect(admin).schedule(
    tokenAddr, 0, data, ethers.ZeroHash, ethers.ZeroHash, DELAY)).wait();
  const id = await lock.hashOperation(tokenAddr, 0, data, ethers.ZeroHash, ethers.ZeroHash);
  say(`     operation ${id}`);
  say(`     pending   ${await lock.isOperationPending(id)}  — visible to anyone, right now`);

  say(`\n  7. trying to execute early…`);
  let early = false;
  try { await lock.connect(admin).execute(tokenAddr, 0, data, ethers.ZeroHash, ethers.ZeroHash); }
  catch { early = true; }
  say(`     refused: ${early}`);
  if (!early) throw new Error("It executed before the delay. The timelock is not working.");

  say(`\n  8. waiting ${DELAY}s…`);
  await sleep((DELAY + 15) * 1000);

  say(`\n  9. executing…`);
  await (await lock.connect(admin).execute(
    tokenAddr, 0, data, ethers.ZeroHash, ethers.ZeroHash)).wait();
  const landed = await token.hasRole(MINTER, victim);
  say(`     MINTER_ROLE granted through the timelock: ${landed}`);
  if (!landed) throw new Error("Execution did not take effect.");

  // ---- 10. tidy up -----------------------------------------------------
  say(`\n  10. revoking it again, through the timelock, to leave nothing behind…`);
  const undo = token.interface.encodeFunctionData("revokeRole", [MINTER, victim]);
  await (await lock.connect(admin).schedule(
    tokenAddr, 0, undo, ethers.ZeroHash, ethers.ZeroHash, DELAY)).wait();
  await sleep((DELAY + 15) * 1000);
  await (await lock.connect(admin).execute(
    tokenAddr, 0, undo, ethers.ZeroHash, ethers.ZeroHash)).wait();
  say(`     still has it: ${await token.hasRole(MINTER, victim)}`);

  say(`\n  REHEARSED. The timelock on ${network.name} is ${lockAddr}`);
  say(`  The token's admin there is now that contract, not a key.`);
  say(`  Hand it back with one scheduled grantRole(DEFAULT_ADMIN_ROLE, <addr>) if needed.\n`);
}

main().catch((e) => { console.error("\n  FAILED:", e.message || e); process.exitCode = 1; });
