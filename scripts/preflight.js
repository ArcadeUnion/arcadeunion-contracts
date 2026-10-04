/**
 * Checks your .env is correct BEFORE you spend anything.
 *
 *   npx hardhat run scripts/preflight.js --network fuji
 *
 * This never prints your private key. It derives the address from it so you can
 * confirm with your own eyes that it matches the wallet you intended to use.
 */
const { ethers, network } = require("hardhat");

const OK = "  [ ok ]";
const NO = "  [FAIL]";
const WARN = "  [warn]";

async function main() {
  let fail = 0;
  console.log(`\nPreflight — network: ${network.name}\n`);

  // --- the key -----------------------------------------------------------
  const raw = (process.env.DEPLOYER_PRIVATE_KEY || "").trim();
  if (!raw) {
    console.log(`${NO} DEPLOYER_PRIVATE_KEY is not set. Copy .env.example to .env and fill it in.`);
    return process.exit(1);
  }
  const key = raw.startsWith("0x") ? raw : `0x${raw}`;
  const hex = key.slice(2);
  if (hex.length !== 64 || !/^[0-9a-fA-F]+$/.test(hex)) {
    console.log(`${NO} DEPLOYER_PRIVATE_KEY is ${hex.length} hex chars; a private key is 64.`);
    console.log(`       You may have copied a seed phrase or an address by mistake.`);
    return process.exit(1);
  }
  let wallet;
  try { wallet = new ethers.Wallet(key); }
  catch { console.log(`${NO} That is not a valid private key.`); return process.exit(1); }

  console.log(`${OK} Private key parses. It is NOT printed here and never will be.`);
  console.log(`       Derived deployer address: ${wallet.address}`);
  console.log(`       ^^^ CHECK THIS MATCHES THE WALLET YOU FUNDED. If not, stop.\n`);

  // --- the five addresses ------------------------------------------------
  const names = ["TREASURY_ADDRESS", "ADMIN_ADDRESS", "NODE_REWARDS_ADDRESS",
                 "GAME_REWARDS_ADDRESS", "ECOSYSTEM_ADDRESS"];
  const addrs = {};
  for (const n of names) {
    const v = (process.env[n] || "").trim();
    if (!v) { console.log(`${NO} ${n} is not set.`); fail++; continue; }
    if (!ethers.isAddress(v)) { console.log(`${NO} ${n} is not a valid address: ${v}`); fail++; continue; }
    addrs[n] = ethers.getAddress(v);
    console.log(`${OK} ${n.padEnd(22)} ${addrs[n]}`);
  }
  if (fail) { console.log(`\n${fail} problem(s). Fix .env and run again.`); return process.exit(1); }

  // --- sanity ------------------------------------------------------------
  console.log();
  const seen = {};
  for (const [n, a] of Object.entries(addrs)) {
    if (seen[a]) console.log(`${WARN} ${n} is the same address as ${seen[a]}. Fine on testnet, but you won't be able to see the split land separately.`);
    else seen[a] = n;
  }
  if (addrs.ADMIN_ADDRESS === wallet.address)
    console.log(`${WARN} ADMIN is the deployer EOA. Fine on Fuji. On mainnet this MUST be a multisig.`);
  if (addrs.TREASURY_ADDRESS === wallet.address)
    console.log(`${WARN} TREASURY is the deployer EOA — it will hold 2,000,000,000 ARCU.`);

  // --- gas ---------------------------------------------------------------
  const bal = await ethers.provider.getBalance(wallet.address);
  const blk = await ethers.provider.getBlock("latest");
  const base = blk.baseFeePerGas ?? 0n;
  const DEPLOY_GAS = 1_768_665n;
  const est = DEPLOY_GAS * (base === 0n ? 1n : base) * 3n; // 3x headroom

  console.log(`\n${bal > 0n ? OK : NO} Deployer balance: ${ethers.formatEther(bal)} AVAX`);
  console.log(`       Chain base fee : ${Number(base) / 1e9} nAVAX`);
  console.log(`       Deployment est.: ~${ethers.formatEther(est)} AVAX (with 3x headroom)`);
  if (bal === 0n) {
    console.log(`${NO} No gas. Fund ${wallet.address} before deploying.`);
    return process.exit(1);
  }
  if (bal < est) {
    console.log(`${WARN} Balance is below the padded estimate. It may still succeed.`);
  } else {
    console.log(`${OK} Comfortably enough for the deployment.`);
  }

  console.log(`\nAll checks passed. You are clear to run:  npm run deploy:fuji\n`);
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
