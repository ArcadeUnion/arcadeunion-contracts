/**
 * Deploys RewardDistributor.
 *
 *   npx hardhat run scripts/deploy-distributor.js --network fuji
 *
 * TESTNET TIMINGS. Mainnet uses months; here the cliff and vest are compressed
 * to minutes so the release curve can actually be watched rather than described.
 * Set CLIFF_SECONDS / VEST_SECONDS to override.
 */
const { ethers, network } = require("hardhat");

async function main() {
  if (network.config.chainId !== 43113) throw new Error("testnet only — mainnet timings differ");

  const [deployer] = await ethers.getSigners();
  const token = process.env.ARCU_TOKEN;
  const admin = process.env.ADMIN_ADDRESS;
  if (!ethers.isAddress(token) || !ethers.isAddress(admin)) throw new Error("ARCU_TOKEN / ADMIN_ADDRESS missing");

  const CLIFF = Number(process.env.CLIFF_SECONDS || 300);    // 5 minutes
  const VEST  = Number(process.env.VEST_SECONDS  || 1800);   // 30 minutes
  const DELAY = Number(process.env.ROOT_DELAY_SECONDS || 600); // 10 min review window (24h on mainnet)
  const now = (await ethers.provider.getBlock("latest")).timestamp;
  const cliffEnd = now + CLIFF;

  console.log(`  deployer   ${deployer.address}`);
  console.log(`  ARCU       ${token}`);
  console.log(`  admin      ${admin}`);
  console.log(`  cliff ends ${new Date(cliffEnd * 1000).toISOString()}  (in ${CLIFF}s)`);
  console.log(`  vest       ${VEST}s after that`);
  console.log(`  root delay ${DELAY}s review window before a root can be claimed\n`);

  const D = await ethers.getContractFactory("RewardDistributor");
  const dist = await D.deploy(token, cliffEnd, VEST, DELAY, admin);
  await dist.waitForDeployment();
  const addr = await dist.getAddress();
  console.log(`  RewardDistributor: ${addr}`);
  console.log(`  vestedFraction now: ${await dist.vestedFraction()}`);
  console.log(`\n  DISTRIBUTOR=${addr}`);
  console.log(`\n  NEXT: fund it with ARCU, then publish an epoch root.`);
  console.log(`  On a fresh full deployment the EmissionController's nodeRewards`);
  console.log(`  address should BE this contract, so emission lands here directly.`);
}
main().catch((e) => { console.error(`\nERROR: ${e.message}\n`); process.exitCode = 1; });
