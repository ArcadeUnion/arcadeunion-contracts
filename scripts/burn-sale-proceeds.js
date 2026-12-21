/**
 * Burn what game-owned sales actually earned.
 *
 * WHY IT DOES NOT JUST BURN THE BALANCE
 *   The selling wallet also holds gas, and may hold coin that has nothing to do
 *   with land. Burning a balance is irreversible and cannot be argued with
 *   afterwards, so this works out what SALES paid and burns exactly that.
 *
 *   For each Sold event it reads `listings(id).seller` — the struct survives the
 *   sale, only `active` is cleared — and counts `toSeller` when that seller is
 *   us. Anything sold by a player is somebody else's money and is never counted.
 *
 * WHAT IT DOES NOT COVER
 *   The platform fee goes to its own recipient, which is a different wallet.
 *   This burns the SELLER's share only. The contract's own burn (burnBps) has
 *   already gone to dEaD before this runs and is not counted again.
 *
 * USAGE
 *   npx hardhat run scripts/burn-sale-proceeds.js --network arcademainnet
 *     -> reports what is owed, sends nothing
 *   BURN=1 npx hardhat run scripts/burn-sale-proceeds.js --network arcademainnet
 *     -> sends it, then records the hash in burns/<network>.json
 *
 * The record is committed on purpose. A burn nobody can check is just a claim.
 */
const fs = require("node:fs");
const path = require("node:path");
const { ethers, network } = require("hardhat");
const { assertChain } = require("./assert-chain");

const DEAD = "0x000000000000000000000000000000000000dEaD";
const MARKET = {
  arcademainnet: "0xC47dC122687FD6879ad0A4F7d1F8Ffb8d3CA64E6",
  arcadefuji:    "0xC5c860b6a6DCE412aEabf3643Fc31c896324419E",
};
// Left behind for gas. Burning the lot would leave the wallet unable to burn again.
const GAS_RESERVE = ethers.parseEther("1");

const statePath = (net) => path.join(__dirname, "..", "burns", `${net}.json`);

function readState(net) {
  const p = statePath(net);
  if (!fs.existsSync(p)) return { network: net, fromBlock: 0, burns: [] };
  return JSON.parse(fs.readFileSync(p, "utf8"));
}

function writeState(net, s) {
  fs.mkdirSync(path.dirname(statePath(net)), { recursive: true });
  fs.writeFileSync(statePath(net), JSON.stringify(s, null, 2) + "\n");
}

async function main() {
  const net = network.name;
  const info = await assertChain(net);
  const market = MARKET[net];
  if (!market) throw new Error(`no marketplace recorded for "${net}"`);

  const [signer] = await ethers.getSigners();
  const mk = await ethers.getContractAt("ArcadeMarketplace", market);
  const state = readState(net);
  const head = await ethers.provider.getBlockNumber();

  console.log(`\n  chain   : ${info.network}, genesis ${info.genesis.slice(0, 18)}…`);
  console.log(`  seller  : ${signer.address}`);
  console.log(`  scanning: blocks ${state.fromBlock} to ${head}\n`);

  const sold = await mk.queryFilter(mk.filters.Sold(), state.fromBlock, head);
  let owed = 0n;
  const counted = [];
  for (const ev of sold) {
    const id = ev.args[0];
    const toSeller = ev.args[6];
    const seller = (await mk.listings(id)).seller;
    if (seller.toLowerCase() !== signer.address.toLowerCase()) {
      console.log(`  skip listing ${id}: sold by ${seller.slice(0, 10)}… — not ours`);
      continue;
    }
    owed += toSeller;
    counted.push({ listing: id.toString(), toSeller: toSeller.toString(), block: ev.blockNumber });
    console.log(`  listing ${id}: ${ethers.formatEther(toSeller)} ARCU to us (block ${ev.blockNumber})`);
  }

  console.log(`\n  sales counted : ${counted.length}`);
  console.log(`  owed to burn  : ${ethers.formatEther(owed)} ARCU`);

  if (owed === 0n) {
    // Still move the cursor: re-scanning settled blocks forever is how a double
    // burn eventually happens.
    state.fromBlock = head + 1;
    writeState(net, state);
    console.log("  nothing to burn. Cursor moved.\n");
    return;
  }

  const bal = await ethers.provider.getBalance(signer.address);
  if (bal < owed + GAS_RESERVE) {
    throw new Error(`balance ${ethers.formatEther(bal)} cannot cover ${ethers.formatEther(owed)} `
                  + `plus a ${ethers.formatEther(GAS_RESERVE)} gas reserve`);
  }

  if (process.env.BURN !== "1") {
    console.log("\n  Nothing sent. Re-run with BURN=1 to send it.\n");
    return;
  }

  const tx = await signer.sendTransaction({ to: DEAD, value: owed });
  const rc = await tx.wait();
  console.log(`\n  burned ${ethers.formatEther(owed)} ARCU -> ${DEAD}`);
  console.log(`  tx ${tx.hash}  (block ${rc.blockNumber})`);

  state.burns.push({
    at: new Date().toISOString(),
    amount: owed.toString(),
    amountArcu: ethers.formatEther(owed),
    tx: tx.hash,
    block: rc.blockNumber,
    sales: counted,
  });
  state.fromBlock = head + 1;
  writeState(net, state);
  console.log(`  recorded in burns/${net}.json — commit it, a burn nobody can check is a claim.\n`);
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
