/**
 * Deploy ArcadeUnionToken to Avalanche C-Chain mainnet. TOKEN ONLY.
 *
 * Nothing else is deployed. At construction the token grants MINTER_ROLE to
 * NOBODY, so the 18,000,000,000 that is not pre-minted cannot be minted by
 * anyone — including the admin — until the admin explicitly grants that role to
 * an EmissionController. Until then the token is inert.
 *
 * The guards below exist because the repo's .env holds TESTNET treasury and
 * admin addresses. Falling back to those on mainnet would hand 2,000,000,000
 * real ARCU to a wallet whose key has lived in a file on a laptop, and would
 * give mint-to-cap authority to another one. So the mainnet addresses must be
 * passed explicitly and are checked against the known testnet wallets.
 *
 *   Dry run:  MAINNET_TREASURY=0x.. MAINNET_ADMIN=0x.. \
 *             npx hardhat run scripts/deploy-token-mainnet.js --network avalanche
 *   Send it:  add CONFIRM=yes
 */
const { ethers, network } = require("hardhat");

// Testnet role wallets. Any of these appearing as a mainnet treasury or admin
// is a mistake, not a choice.
const TESTNET_WALLETS = [
  "0x28a19128717345524a54e1e8f3d1a51c0128cc47",  // Fuji admin
  "0xf316b7ba2acfb0b2ae35f7300cf6a8bd607315c2",  // Fuji treasury
  "0xde5521d2ca874c2d31432246848a08539f1a73fd",  // Fuji node rewards
  "0x536f5dc5beaee2ce46d4b14a2cf2158e4a23c4d7",  // Fuji game rewards
  "0xc2bd42f487d965a6ec9c1938aa411d1afdddf544",  // Fuji ecosystem
];

const fail = (msg) => { console.error(`\n  REFUSED: ${msg}\n`); process.exit(1); };

async function main() {
  const confirm = process.env.CONFIRM === "yes";
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();

  // --- guard: right chain -------------------------------------------------
  if (Number(net.chainId) !== 43114) fail(`this script is for Avalanche mainnet (43114), got ${net.chainId}`);

  // --- guard: explicit addresses, no fallback -----------------------------
  const treasury = process.env.MAINNET_TREASURY;
  const admin = process.env.MAINNET_ADMIN;
  if (!treasury || !admin) fail("MAINNET_TREASURY and MAINNET_ADMIN must both be set explicitly");

  let T, A;
  try { T = ethers.getAddress(treasury); } catch { fail(`MAINNET_TREASURY is not a valid address: ${treasury}`); }
  try { A = ethers.getAddress(admin); } catch { fail(`MAINNET_ADMIN is not a valid address: ${admin}`); }
  if (T === A) fail("treasury and admin must be different wallets");
  for (const [label, a] of [["treasury", T], ["admin", A]]) {
    if (TESTNET_WALLETS.includes(a.toLowerCase())) fail(`${label} ${a} is a TESTNET wallet`);
    if (a.toLowerCase() === deployer.address.toLowerCase()) fail(`${label} must not be the deployer`);
  }

  // --- guard: nonce, so the address is the one that was published ---------
  const nonce = await ethers.provider.getTransactionCount(deployer.address);
  const predicted = ethers.getCreateAddress({ from: deployer.address, nonce });
  const EXPECTED = "0x1048D02787fB3304B9694C3a9f172549E58e77Bd";
  if (nonce !== 0) {
    console.log(`\n  WARNING: deployer nonce is ${nonce}, not 0.`);
    console.log(`  The token will land at ${predicted}, NOT the published ${EXPECTED}.`);
    if (confirm) fail("refusing to deploy to an unpublished address — review first");
  }
  if ((await ethers.provider.getCode(predicted)) !== "0x") fail(`${predicted} already has code`);

  // --- costs ---------------------------------------------------------------
  const Token = await ethers.getContractFactory("ArcadeUnionToken");
  const tx = await Token.getDeployTransaction(T, A);
  const gas = await ethers.provider.estimateGas({ ...tx, from: deployer.address });
  const fee = await ethers.provider.getFeeData();
  const cost = gas * (fee.maxFeePerGas ?? fee.gasPrice ?? 0n);
  const balance = await ethers.provider.getBalance(deployer.address);

  console.log(`\n  ArcadeUnionToken -> Avalanche C-Chain (${net.chainId})`);
  console.log(`  ${"-".repeat(62)}`);
  console.log(`  deployer        ${deployer.address}  nonce ${nonce}`);
  console.log(`  treasury        ${T}`);
  console.log(`                  receives 2,000,000,000 ARCU immediately`);
  console.log(`  admin           ${A}`);
  console.log(`                  DEFAULT_ADMIN_ROLE — can grant MINTER_ROLE`);
  console.log(`  MINTER_ROLE     nobody. The other 18,000,000,000 is unmintable`);
  console.log(`                  until admin grants it.`);
  console.log(`  will deploy to  ${predicted}${predicted === EXPECTED ? "   (matches the published address)" : ""}`);
  console.log(`  ${"-".repeat(62)}`);
  console.log(`  gas             ${gas.toLocaleString()}`);
  console.log(`  est. cost       ${ethers.formatEther(cost)} AVAX`);
  console.log(`  balance         ${ethers.formatEther(balance)} AVAX`);
  if (balance < cost) fail("deployer cannot cover the deployment");

  if (!confirm) {
    console.log(`\n  DRY RUN — nothing sent. Add CONFIRM=yes to deploy.\n`);
    return;
  }

  console.log(`\n  deploying...`);
  const token = await Token.deploy(T, A);
  await token.waitForDeployment();
  const addr = await token.getAddress();
  const receipt = await token.deploymentTransaction().wait();

  console.log(`  deployed at ${addr}`);
  console.log(`  tx ${receipt.hash}  block ${receipt.blockNumber}  gas ${receipt.gasUsed.toLocaleString()}`);

  // --- verify the on-chain state, do not assume it ------------------------
  const ADMIN_ROLE = await token.DEFAULT_ADMIN_ROLE();
  const MINTER_ROLE = await token.MINTER_ROLE();
  const checks = [
    ["name", await token.name(), "Arcade Union Token"],
    ["symbol", await token.symbol(), "ARCU"],
    ["decimals", String(await token.decimals()), "18"],
    ["cap", (await token.cap()).toString(), ethers.parseEther("20000000000").toString()],
    ["totalSupply", (await token.totalSupply()).toString(), ethers.parseEther("2000000000").toString()],
    ["treasury balance", (await token.balanceOf(T)).toString(), ethers.parseEther("2000000000").toString()],
    ["admin has DEFAULT_ADMIN_ROLE", String(await token.hasRole(ADMIN_ROLE, A)), "true"],
    ["deployer has DEFAULT_ADMIN_ROLE", String(await token.hasRole(ADMIN_ROLE, deployer.address)), "false"],
    ["anyone has MINTER_ROLE", String(await token.hasRole(MINTER_ROLE, A) || await token.hasRole(MINTER_ROLE, deployer.address)), "false"],
  ];
  console.log(`\n  on-chain state`);
  let bad = 0;
  for (const [label, got, want] of checks) {
    const ok = got === want;
    if (!ok) bad++;
    console.log(`    ${ok ? "ok  " : "FAIL"} ${label.padEnd(30)} ${got}${ok ? "" : `  (expected ${want})`}`);
  }
  console.log(bad ? `\n  ${bad} CHECK(S) FAILED\n` : `\n  all checks passed\n`);
  console.log(`  https://snowtrace.io/address/${addr}`);
  console.log(`\n  verify with:`);
  console.log(`    npx hardhat verify --network avalanche ${addr} ${T} ${A}\n`);
}

main().catch((e) => { console.error(e); process.exit(1); });
