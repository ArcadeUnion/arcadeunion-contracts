/**
 * A disposable token + timelock on Avalanche MAINNET, for rehearsing the
 * handover with the REAL Safe, the REAL Ledger and the REAL Safe UI —
 * without the real token being anywhere near it.
 *
 *   SAFE=0x.. CONFIRM=yes npx hardhat run scripts/deploy-rehearsal-pair.js --network avalanche
 *
 * WHY ON MAINNET, WHICH LOOKS LIKE THE WRONG ANSWER
 *   Safe's hosted service does not support Fuji. Asked its own config service
 *   on 6 Oct 2026: 54 chains, 43114 present, 43113 absent. So the one part of
 *   this that is still untested — a Safe driving a timelock, a Ledger being
 *   asked to blind-sign schedule() calldata, and confirm/confirm/EXECUTE — can
 *   only be rehearsed where the Safe actually lives.
 *
 *   The target is a throwaway deployment of the same contract, so the rehearsal
 *   is byte-for-byte faithful and cannot touch 0x1048D027… at all. The cost is
 *   gas on roughly 3.4M units; the real token's own deploy was 889,784 gas for
 *   about 0.0001 AVAX, so this is pennies.
 *
 * It deploys. It hands over nothing. Every role movement happens from the Safe.
 */
const { ethers, network } = require("hardhat");

const REAL_TOKEN = "0x1048D02787fB3304B9694C3a9f172549E58e77Bd";
const DELAY = 900;                       // 15 minutes — long enough to prove it

async function main() {
  const safe = process.env.SAFE;
  if (!ethers.isAddress(safe)) throw new Error("Set SAFE to the treasury Safe.");
  if (network.config.chainId !== 43114) {
    throw new Error("This exists specifically to run where the Safe lives: 43114.");
  }
  if (process.env.CONFIRM !== "yes") throw new Error("Re-run with CONFIRM=yes.");

  const code = await ethers.provider.getCode(safe);
  if (code === "0x") throw new Error(`${safe} has no code here. That is not a Safe.`);

  const [deployer] = await ethers.getSigners();
  const bal = await ethers.provider.getBalance(deployer.address);
  console.log(`\n  deployer : ${deployer.address}  ${ethers.formatEther(bal)} AVAX`);
  if (bal === 0n) throw new Error("No AVAX for gas.");

  // A throwaway token, same code as the real one. Treasury is the deployer so
  // no supply lands anywhere meaningful; admin is the Safe, which is the whole
  // point — the Safe must be the thing doing the handover.
  console.log(`\n  deploying a THROWAWAY ArcadeUnionToken (admin = the Safe)…`);
  const Token = await ethers.getContractFactory("ArcadeUnionToken");
  const token = await Token.deploy(deployer.address, safe);
  await token.waitForDeployment();
  const tokenAddr = await token.getAddress();
  if (tokenAddr.toLowerCase() === REAL_TOKEN.toLowerCase()) {
    throw new Error("Impossible, but check everything before continuing.");
  }
  console.log(`     ${tokenAddr}   <-- NOT the real ARCU. Nothing here has value.`);

  console.log(`\n  deploying a timelock (delay ${DELAY}s, proposer/executor = the Safe)…`);
  const Lock = await ethers.getContractFactory("ArcadeUnionTimelock");
  const lock = await Lock.deploy(DELAY, [safe], [safe], ethers.ZeroAddress);
  await lock.waitForDeployment();
  const lockAddr = await lock.getAddress();
  console.log(`     ${lockAddr}`);

  console.log(`\n  Now do the handover FROM THE SAFE UI, against the throwaway:`);
  console.log(`\n   a) ${tokenAddr}`);
  console.log(`      grantRole(0x00…00, ${lockAddr})`);
  console.log(`\n   b) check, and read it TWICE before going on:`);
  console.log(`      TOKEN=${tokenAddr} SAFE=${safe} LOCK=${lockAddr} \\`);
  console.log(`        npx hardhat run scripts/check-custody.js --network avalanche`);
  console.log(`\n   c) ${tokenAddr}`);
  console.log(`      renounceRole(0x00…00, ${safe})`);
  console.log(`\n   d) schedule something through ${lockAddr}, wait ${DELAY}s, execute it.`);
  console.log(`\n  If every one of those worked, the real one will too.\n`);
}

main().catch((e) => { console.error(e.message || e); process.exitCode = 1; });
