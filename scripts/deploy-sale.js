/**
 * Phase 2: FounderNodeLicence + LicenceSale (+ a USDCARC test double).
 *
 *   npx hardhat run scripts/deploy-sale.js --network fuji
 *
 * Requires DEPLOYER_PRIVATE_KEY and ADMIN_PRIVATE_KEY in .env, plus the already
 * deployed ARCU token address in ARCU_TOKEN.
 *
 * USDCARC exists so purchases can actually be tested on a network where you
 * hold no real USDC. It is a test double and this script refuses to run anywhere
 * but a testnet.
 */
const { ethers, network } = require("hardhat");

const addr = (n) => {
  const v = (process.env[n] || "").trim();
  if (!ethers.isAddress(v)) throw new Error(`${n} missing or invalid`);
  return ethers.getAddress(v);
};

async function main() {
  if (network.config.chainId !== 43113) {
    throw new Error(`Refusing to run on chainId ${network.config.chainId}. ` +
      `This script deploys the USDCARC test token and is testnet-only.`);
  }

  const [deployer] = await ethers.getSigners();
  const adminKey = (process.env.ADMIN_PRIVATE_KEY || "").trim();
  if (!adminKey) throw new Error("ADMIN_PRIVATE_KEY not set");
  const admin = new ethers.Wallet(adminKey.startsWith("0x") ? adminKey : `0x${adminKey}`, ethers.provider);

  const arcuAddr = addr("ARCU_TOKEN");
  const treasury = addr("TREASURY_ADDRESS");
  const adminAddr = addr("ADMIN_ADDRESS");

  // The operating draw needs its own destination. On mainnet this must be a
  // wallet distinct from treasury and admin.
  let operations;
  try { operations = addr("OPERATIONS_ADDRESS"); }
  catch {
    operations = addr("ECOSYSTEM_ADDRESS");
    console.log("  NOTE: OPERATIONS_ADDRESS not set — using ECOSYSTEM_ADDRESS as a");
    console.log("        testnet stand-in. On mainnet this must be its own wallet.\n");
  }

  if (admin.address.toLowerCase() !== adminAddr.toLowerCase()) {
    throw new Error(`ADMIN_PRIVATE_KEY derives ${admin.address}, but ADMIN_ADDRESS is ${adminAddr}`);
  }

  console.log(`network    : ${network.name} (${network.config.chainId})`);
  console.log(`deployer   : ${deployer.address}  [${ethers.formatEther(await ethers.provider.getBalance(deployer.address))} AVAX]`);
  console.log(`admin      : ${admin.address}  [${ethers.formatEther(await ethers.provider.getBalance(admin.address))} AVAX]`);
  console.log(`ARCU token : ${arcuAddr}`);
  console.log(`treasury   : ${treasury}`);
  console.log(`operations : ${operations}\n`);

  // Reuse an existing USDCARC when one is set, so tester balances survive a
  // redeploy of the licence and sale contracts.
  let usdc;
  if (process.env.USDCARC_TOKEN && ethers.isAddress(process.env.USDCARC_TOKEN)) {
    usdc = await ethers.getContractAt("USDCARC", process.env.USDCARC_TOKEN);
    console.log(`reusing USDCARC     : ${await usdc.getAddress()}`);
  } else {
    console.log("deploying USDCARC (TESTNET ONLY)...");
    usdc = await (await ethers.getContractFactory("USDCARC")).deploy();
    await usdc.waitForDeployment();
    console.log(`  USDCARC            : ${await usdc.getAddress()}`);
  }

  console.log("deploying FounderNodeLicence...");
  const licence = await (await ethers.getContractFactory("FounderNodeLicence"))
    .deploy(adminAddr, "https://arcadeunion.com/licence/");
  await licence.waitForDeployment();
  console.log(`  FounderNodeLicence : ${await licence.getAddress()}`);

  console.log("deploying LicenceSale...");
  const sale = await (await ethers.getContractFactory("LicenceSale")).deploy(
    await licence.getAddress(), arcuAddr, await usdc.getAddress(),
    treasury, operations, adminAddr);
  await sale.waitForDeployment();
  console.log(`  LicenceSale        : ${await sale.getAddress()}\n`);

  console.log("wiring, signed by admin...");
  await (await licence.connect(admin).grantRole(await licence.MINTER_ROLE(), await sale.getAddress())).wait();
  console.log("  MINTER_ROLE granted to LicenceSale");

  // GIVEAWAY_MINTER_ROLE mints the 500-licence operator pool and nothing else.
  // It is a SEPARATE role on purpose: the airdrop is run by a script, and the key
  // a script holds should not also be able to mint the reserve or grant roles.
  //
  // Defaulting it to the admin here keeps a testnet deploy usable in one step, but
  // that default throws away the separation the role exists for. ON MAINNET SET
  // GIVEAWAY_MINTER to its own address.
  const giveawayMinter = ethers.isAddress((process.env.GIVEAWAY_MINTER || "").trim())
    ? ethers.getAddress(process.env.GIVEAWAY_MINTER.trim())
    : adminAddr;
  await (await licence.connect(admin)
    .grantRole(await licence.GIVEAWAY_MINTER_ROLE(), giveawayMinter)).wait();
  console.log(`  GIVEAWAY_MINTER_ROLE granted to ${giveawayMinter}`
    + (giveawayMinter === adminAddr
        ? "\n    ^ this is the ADMIN. Fine on Fuji; give it its own key on mainnet."
        : ""));

  // $0.001 per ARCU => 1000 ARCU per USD. A starting figure for testing only.
  await (await sale.connect(admin).setArcuPerUsd(ethers.parseEther("1000"))).wait();
  console.log("  arcuPerUsd set to 1000e18  ($0.001 per ARCU, a test figure)\n");

  // Top up only if the balance is thin (a redeploy keeps the existing float). $510,000 is the minimum needed to reach
  // licence 2,000, where the 50% ARCU / 50% USDC split and the burn begin —
  // below that the most interesting mechanic cannot be exercised at all.
  const held = await usdc.balanceOf(deployer.address);
  if (held < 1_000_000n * 10n ** 6n) {
    await (await usdc.mint(deployer.address, 2_000_000n * 10n ** 6n)).wait();
    console.log(`  minted 2,000,000 USDCARC to the deployer`);
  } else {
    console.log(`  deployer already holds ${(Number(held) / 1e6).toLocaleString()} USDCARC — no top-up needed`);
  }
  console.log(`  testers can self-serve 100,000 at a time via faucet()\n`);

  console.log("--- state ---");
  console.log(`  licence cap        : ${await licence.MAX_SUPPLY()} (sale ${await licence.SALE_SUPPLY()}, reserve ${await licence.RESERVED_SUPPLY()}, giveaway ${await licence.GIVEAWAY_SUPPLY()})`);
  console.log(`  next licence price : $${await sale.priceUSD(0)}`);
  const [u, a, t] = await sale.quote(1);
  console.log(`  quote for 1        : ${ethers.formatUnits(u, 6)} USDC + ${ethers.formatEther(a)} ARCU  (total $${ethers.formatUnits(t, 6)})`);
  console.log(`  sale paused        : ${await sale.paused()}`);

  console.log(`\nAdd to .env:`);
  console.log(`  USDC_TOKEN=${await usdc.getAddress()}`);
  console.log(`  LICENCE=${await licence.getAddress()}`);
  console.log(`  SALE=${await sale.getAddress()}`);
}
main().catch((e) => { console.error(`\nERROR: ${e.message}\n`); process.exitCode = 1; });
