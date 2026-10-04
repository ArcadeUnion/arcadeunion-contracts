/**
 * Deploy ArcadeRegistry and register Pixel Racers — linking the token, NFT and
 * item contracts already live on Arcade Union Network.
 *
 *   npx hardhat run scripts/deploy-arcade-registry.js --network arcadeunion
 */
const { ethers } = require("hardhat");

/**
 * GAS HEADROOM IS NOT OPTIONAL ON THIS CHAIN.
 *
 * `eth_estimateGas` here is evaluated against a view that can lag a just-mined
 * transaction, so a call depending on very recent state gets an estimate that is
 * a few thousand gas short. The transaction then runs OUT OF GAS rather than
 * reverting, and the error says nothing useful — ethers reports empty calldata
 * and no reason, and the only tell is `gas == gasUsed` in the receipt.
 *
 * That cost real time to find. The giveaway was reading the transaction back off
 * chain: selector and arguments were perfect, limit 76,869, used 76,869, while
 * the same call in isolation needed 78,785.
 *
 * Same family as the stale `totalSold` trap in PARKED.md, and the same fix the
 * licence sale already uses: send headroom rather than the exact quote.
 */
const HEADROOM = 150n;   // percent

async function send(promiseFn, label) {
  const tx = await promiseFn();
  const r = await tx.wait();
  if (r.status !== 1) throw new Error(`${label} failed (gas ${r.gasUsed}/${tx.gasLimit})`);
  return r;
}

/** Estimate, add headroom, and return overrides. */
async function gas(contract, method, args) {
  const est = await contract[method].estimateGas(...args);
  return { gasLimit: (est * HEADROOM) / 100n };
}

// Per-network addresses. Defaults are the DEVNET deployment; the Fuji L1 has
// its own, so they come from the environment there.
//
// THE CHAIN ID GUARD BELOW CANNOT CATCH A MIX-UP. The devnet and the Fuji L1
// both report 242424, so pointing this at the wrong network with the wrong
// addresses would sail past `chainId !== 242424n` and register a game linked to
// three addresses holding no code. Hence requireCode() -- that is the check
// that actually distinguishes them.
const TOKEN = process.env.ARCADE_TOKEN || "0x41Bbc84928fd34B0D07eDf9DB1c30e0936CEB79a";  // RACE
const NFT   = process.env.ARCADE_NFT   || "0x2c74582baAf20E8b288455C0D2Df82eFe957B120";  // DRIVER
const ITEMS = process.env.ARCADE_ITEMS || "0x817c339B70b5768EF19249dE827F361366AFf86D";  // Items

/** Fail loudly if an address holds no code on the chain we are actually on. */
async function requireCode(label, addr) {
  const code = await ethers.provider.getCode(addr);
  if (code === "0x" || code === "0x0") {
    throw new Error(
      `${label} ${addr} has NO CODE on this chain. Wrong network, or wrong ` +
      `address for it. Both the devnet and the Fuji L1 are chain 242424, so ` +
      `set ARCADE_TOKEN / ARCADE_NFT / ARCADE_ITEMS for the one you mean.`);
  }
  console.log(`  ${label.padEnd(6)} ${addr}  code ${(code.length - 2) / 2} bytes`);
}

async function main() {
  const [dep] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  if (net.chainId !== 242424n) throw new Error(`expected 242424, got ${net.chainId}`);
  const before = await ethers.provider.getBalance(dep.address);

  console.log(`  linking on chain ${net.chainId} as ${dep.address}`);
  await requireCode("TOKEN", TOKEN);
  await requireCode("NFT", NFT);
  await requireCode("ITEMS", ITEMS);
  console.log();

  const reg = await (await ethers.getContractFactory("ArcadeRegistry")).deploy(dep.address);
  await reg.waitForDeployment();
  console.log(`  ArcadeRegistry    ${await reg.getAddress()}\n`);

  // Take the id from the EVENT, never by reading gameCount() back.
  //
  // Reading state immediately after a transaction can return a stale view on
  // this chain — the first attempt at this script did exactly that, got 0, and
  // reverted the next call with NoSuchGame(0). The receipt cannot be stale.
  // (Same class of trap as the stale `totalSold` documented in PARKED.md.)
  const rArgs = ["Pixel Racers", "https://pixelracers.example", "ipfs://pixelracers/meta.json", TOKEN];
  const rr = await send(async () => reg.registerGame(...rArgs, await gas(reg, "registerGame", rArgs)), "registerGame");
  const id = rr.logs.map((l) => { try { return reg.interface.parseLog(l); } catch { return null; } })
                    .find((e) => e && e.name === "GameRegistered").args.gameId;
  const note = "first-party demo game, contracts deployed via AU factories";
  await send(async () => reg.linkNftContract(id, NFT, await gas(reg, "linkNftContract", [id, NFT])), "linkNft");
  await send(async () => reg.linkItemContract(id, ITEMS, await gas(reg, "linkItemContract", [id, ITEMS])), "linkItem");
  await send(async () => reg.setVerification(id, 1, note, await gas(reg, "setVerification", [id, 1, note])), "verify");

  const g = await reg.game(id);
  const S = ["Active", "Paused", "Retired"], V = ["None", "Verified", "Flagged"];
  console.log(`  game #${id}  ${g.gameName}`);
  console.log(`    developer     ${g.developer}`);
  console.log(`    website       ${g.website}`);
  console.log(`    token         ${g.tokenAddress}`);
  console.log(`    nft           ${(await reg.nftContracts(id)).join(", ")}`);
  console.log(`    items         ${(await reg.itemContracts(id)).join(", ")}`);
  console.log(`    dev status    ${S[g.status]}          (developer-controlled)`);
  console.log(`    verification  ${V[g.verification]}    (Arcade-Union-controlled)`);
  console.log(`    note          "${g.verificationNote}"`);

  // Prove the separation on a live chain, not just in tests.
  console.log(`\n  separation of powers, checked against the deployed contract:`);
  const fns = reg.interface.fragments.filter((f) => f.type === "function").map((f) => f.name);
  console.log(`    deleteGame() exists?      ${fns.includes("deleteGame")}`);
  console.log(`    adminUpdateGame() exists? ${fns.includes("adminUpdateGame")}`);

  const outsider = ethers.Wallet.createRandom().connect(ethers.provider);
  try {
    await reg.connect(outsider).updateGame.staticCall(id, "Hijacked", "", "", ethers.ZeroAddress);
    console.log(`    outsider edit:            ALLOWED  <-- BUG`);
  } catch {
    console.log(`    outsider edit:            reverted`);
  }

  console.log(`\n  ARCU spent: ${ethers.formatEther(before - (await ethers.provider.getBalance(dep.address)))}`);
}
main().catch((e) => { console.error("ERROR:", e.message); process.exitCode = 1; });
