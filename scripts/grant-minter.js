/**
 * Grants MINTER_ROLE on the token to the EmissionController, signed by the admin.
 *
 *   TOKEN=0x.. CONTROLLER=0x.. npx hardhat run scripts/grant-minter.js --network fuji
 *
 * Requires ADMIN_PRIVATE_KEY in .env.
 *
 * TESTNET PATTERN ONLY. On mainnet the admin is a multisig behind a timelock and
 * this transaction is proposed and signed in the Safe UI — there is no admin
 * private key sitting in a file. Do not carry this script across.
 */
const { ethers } = require("hardhat");

async function main() {
  const tokenAddr = process.env.TOKEN;
  const ctrlAddr = process.env.CONTROLLER;
  if (!ethers.isAddress(tokenAddr) || !ethers.isAddress(ctrlAddr)) {
    throw new Error("Set TOKEN and CONTROLLER to the deployed addresses.");
  }

  const raw = (process.env.ADMIN_PRIVATE_KEY || "").trim();
  if (!raw) throw new Error("ADMIN_PRIVATE_KEY not set in .env");
  const key = raw.startsWith("0x") ? raw : `0x${raw}`;
  if (key.length !== 66) throw new Error("ADMIN_PRIVATE_KEY is not 64 hex characters");

  const admin = new ethers.Wallet(key, ethers.provider);
  const token = await ethers.getContractAt("ArcadeUnionToken", tokenAddr);

  const ADMIN_ROLE = await token.DEFAULT_ADMIN_ROLE();
  const MINTER = await token.MINTER_ROLE();

  console.log(`\n  admin signer : ${admin.address}`);
  const bal = await ethers.provider.getBalance(admin.address);
  console.log(`  balance      : ${ethers.formatEther(bal)} AVAX`);
  if (bal === 0n) throw new Error("Admin wallet has no AVAX. Send it some for gas first.");

  if (!(await token.hasRole(ADMIN_ROLE, admin.address))) {
    throw new Error(
      `${admin.address} does not hold DEFAULT_ADMIN_ROLE on this token.\n` +
      `       ADMIN_PRIVATE_KEY is probably for the wrong account.`);
  }
  console.log(`  holds admin  : yes`);

  if (await token.hasRole(MINTER, ctrlAddr)) {
    console.log(`\n  Controller already has MINTER_ROLE. Nothing to do.\n`);
    return;
  }

  console.log(`\n  granting MINTER_ROLE to ${ctrlAddr} ...`);
  const tx = await token.connect(admin).grantRole(MINTER, ctrlAddr);
  console.log(`  tx: ${tx.hash}`);
  const rc = await tx.wait();
  console.log(`  mined in block ${rc.blockNumber}, gas used ${rc.gasUsed}`);

  const ok = await token.hasRole(MINTER, ctrlAddr);
  console.log(`\n  controller has MINTER_ROLE: ${ok}`);
  if (!ok) throw new Error("Grant did not take effect.");

  const ctrl = await ethers.getContractAt("EmissionController", ctrlAddr);
  console.log(`  mintable right now       : ${ethers.formatEther(await ctrl.mintable())} ARCU`);
  console.log(`\n  Emission is now live. Anyone can call mint() — try it from a`);
  console.log(`  wallet with no permissions at all:  npm run mint\n`);
}
main().catch((e) => { console.error(`\n  ERROR: ${e.message}\n`); process.exitCode = 1; });
