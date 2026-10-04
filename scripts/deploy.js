/**
 * Deploys ArcadeUnionToken + EmissionController and wires the minter role.
 *
 * This script NEVER creates, stores or prints a private key. It reads one from
 * the environment and hands it to Hardhat's signer. You run it; nobody else.
 *
 *   npx hardhat run scripts/deploy.js --network fuji
 */
const { ethers, network } = require("hardhat");

function requireAddr(name) {
  const v = process.env[name];
  if (!v || !ethers.isAddress(v)) {
    throw new Error(`${name} missing or not a valid address. See .env.example`);
  }
  return ethers.getAddress(v);
}

async function main() {
  if (network.name === "hardhat") {
    throw new Error("Refusing to 'deploy' to the ephemeral in-process network. Use --network fuji.");
  }

  const [deployer] = await ethers.getSigners();
  if (!deployer) throw new Error("No signer. Is DEPLOYER_PRIVATE_KEY set in .env?");

  const treasury = requireAddr("TREASURY_ADDRESS");
  const admin    = requireAddr("ADMIN_ADDRESS");
  const nodes    = requireAddr("NODE_REWARDS_ADDRESS");
  const games    = requireAddr("GAME_REWARDS_ADDRESS");
  const eco      = requireAddr("ECOSYSTEM_ADDRESS");

  const bal = await ethers.provider.getBalance(deployer.address);
  console.log(`network   : ${network.name} (chainId ${network.config.chainId})`);
  console.log(`deployer  : ${deployer.address}  [${ethers.formatEther(bal)} AVAX]`);
  console.log(`treasury  : ${treasury}`);
  console.log(`admin     : ${admin}`);
  console.log(`nodes     : ${nodes}`);
  console.log(`games     : ${games}`);
  console.log(`ecosystem : ${eco}`);

  if (admin.toLowerCase() === deployer.address.toLowerCase()) {
    console.log("\n  WARNING: admin is the deployer EOA. Acceptable on Fuji.");
    console.log("           On mainnet this MUST be a multisig behind a timelock.");
  }
  if (treasury.toLowerCase() === deployer.address.toLowerCase()) {
    console.log("  WARNING: treasury is the deployer EOA — it will hold 2,000,000,000 ARCU.");
    console.log("           On mainnet this MUST be a multisig.");
  }
  if (bal === 0n) throw new Error("Deployer has no AVAX for gas. Fund it from the Fuji faucet.");

  console.log("\ndeploying ArcadeUnionToken...");
  const Token = await ethers.getContractFactory("ArcadeUnionToken");
  const token = await Token.deploy(treasury, admin);
  await token.waitForDeployment();
  const tokenAddr = await token.getAddress();
  console.log(`  ArcadeUnionToken : ${tokenAddr}`);

  // Genesis is the moment emission starts accruing. Set to now for a testnet run.
  const genesis = (await ethers.provider.getBlock("latest")).timestamp;

  console.log("deploying EmissionController...");
  const Ctrl = await ethers.getContractFactory("EmissionController");
  const ctrl = await Ctrl.deploy(tokenAddr, nodes, games, eco, genesis, admin);
  await ctrl.waitForDeployment();
  const ctrlAddr = await ctrl.getAddress();
  console.log(`  EmissionController: ${ctrlAddr}`);
  console.log(`  genesis timestamp : ${genesis}`);

  // The deployer can only do this if it still holds admin. If admin is already a
  // multisig, this step is performed by that multisig instead, not here.
  if (admin.toLowerCase() === deployer.address.toLowerCase()) {
    console.log("\ngranting MINTER_ROLE to the EmissionController...");
    await (await token.grantRole(await token.MINTER_ROLE(), ctrlAddr)).wait();
    console.log("  granted.");
  } else {
    console.log("\n  ACTION REQUIRED: admin is not the deployer, so grant MINTER_ROLE");
    console.log(`  from the admin multisig:  token.grantRole(MINTER_ROLE, ${ctrlAddr})`);
  }

  console.log("\n--- post-deploy state ---");
  console.log(`  name / symbol : ${await token.name()} / ${await token.symbol()}`);
  console.log(`  cap           : ${ethers.formatEther(await token.cap())} ARCU`);
  console.log(`  total supply  : ${ethers.formatEther(await token.totalSupply())} ARCU`);
  console.log(`  treasury bal  : ${ethers.formatEther(await token.balanceOf(treasury))} ARCU`);
  console.log(`  schedule total: ${ethers.formatEther(await ctrl.TOTAL_EMISSION())} ARCU`);

  console.log("\nNEXT:");
  console.log("  1. Verify both contracts on the explorer so the source is public.");
  console.log("  2. Publish both addresses on arcadeunion.com/transparency.html.");
  console.log("  3. Confirm the deployer holds no roles it should not.");
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
