/**
 * Buys in MAX_PER_TX batches until totalSold reaches TARGET.
 *
 *   TARGET=2010 npx hardhat run scripts/buy-to.js --network fuji
 *
 * Resumable: it reads totalSold from the chain each run, so if it stops for any
 * reason you can simply run it again. It checks balances and gas before every
 * transaction and halts cleanly rather than failing mid-flight.
 */
const { ethers } = require("hardhat");
const E = v => Number(ethers.formatEther(v)).toLocaleString("en-GB",{maximumFractionDigits:2});
const U6 = v => Number(ethers.formatUnits(v,6)).toLocaleString("en-GB",{maximumFractionDigits:0});

const MIN_AVAX = ethers.parseEther("0.15");   // stop while there is still gas left

async function main(){
  const TARGET = Number(process.env.TARGET || 2010);
  const sale = await ethers.getContractAt("LicenceSale", process.env.SALE);
  const lic  = await ethers.getContractAt("FounderNodeLicence", process.env.LICENCE);
  const usdc = await ethers.getContractAt("USDCARC", process.env.USDCARC_TOKEN);
  const arcu = await ethers.getContractAt("ArcadeUnionToken", process.env.ARCU_TOKEN);
  const [me] = await ethers.getSigners();
  const saleAddr = process.env.SALE;
  const MAX = Number(await sale.MAX_PER_TX());

  // approvals once
  if ((await usdc.allowance(me.address, saleAddr)) < ethers.MaxUint256 / 2n) {
    console.log("  approving USDCARC..."); await (await usdc.approve(saleAddr, ethers.MaxUint256)).wait();
  }
  if ((await arcu.allowance(me.address, saleAddr)) < ethers.MaxUint256 / 2n) {
    console.log("  approving ARCU...");    await (await arcu.approve(saleAddr, ethers.MaxUint256)).wait();
  }

  const supplyAtStart = await arcu.totalSupply();
  let n = 0, gasUsed = 0n, firstBurnAt = null;

  while (true) {
    const sold = Number(await sale.totalSold());
    if (sold >= TARGET) { console.log(`\n  reached ${sold}. done.`); break; }

    const qty = Math.min(MAX, TARGET - sold);
    const [usdcDue, arcuDue] = await sale.quote(qty);

    const [uBal, aBal, gBal] = [await usdc.balanceOf(me.address),
                                await arcu.balanceOf(me.address),
                                await ethers.provider.getBalance(me.address)];
    if (uBal < usdcDue) { console.log(`\n  STOP: need ${U6(usdcDue)} USDCARC, have ${U6(uBal)}`); break; }
    if (aBal < arcuDue) { console.log(`\n  STOP: need ${E(arcuDue)} ARCU, have ${E(aBal)}`); break; }
    if (gBal < MIN_AVAX){ console.log(`\n  STOP: gas down to ${E(gBal)} AVAX — top up and re-run`); break; }

    // Headroom on the slippage limits. The quote is read from a public RPC that
    // can serve slightly stale state, so by the time the transaction executes the
    // ladder may already have stepped up. Passing the exact quote as the maximum
    // makes every such case revert. A real buyer UI would do the same thing.
    const maxU = (usdcDue * 130n) / 100n;
    const maxA = (arcuDue * 130n) / 100n;
    if (uBal < maxU) { console.log(`\n  STOP: need up to ${U6(maxU)} USDCARC with headroom, have ${U6(uBal)}`); break; }

    let rc;
    try {
      rc = await (await sale.buy(qty, maxU, maxA)).wait();
    } catch (err) {
      // One retry against freshly read state before giving up.
      console.log(`  retrying after: ${(err.shortMessage || err.message).split("\n")[0]}`);
      const [u2, a2] = await sale.quote(qty);
      rc = await (await sale.buy(qty, (u2 * 150n) / 100n, (a2 * 150n) / 100n)).wait();
    }
    gasUsed += rc.gasUsed; n++;
    if (arcuDue > 0n && firstBurnAt === null) firstBurnAt = sold + qty;

    const now = sold + qty;
    if (n === 1 || now % 250 === 0 || arcuDue > 0n || now >= TARGET) {
      console.log(`  sold ${String(now).padStart(5)} | rung $${String(await sale.priceUSD(now)).padStart(5)}` +
        ` | paid ${U6(usdcDue).padStart(8)} USDCARC` +
        (arcuDue > 0n ? ` + ${E(arcuDue)} ARCU burned` : "") +
        ` | gas ${rc.gasUsed}`);
    }
  }

  const burned = supplyAtStart - (await arcu.totalSupply());
  console.log(`\n  transactions      ${n}`);
  console.log(`  gas used          ${gasUsed.toLocaleString()}`);
  console.log(`  licences owned    ${await lic.balanceOf(me.address)}`);
  console.log(`  total sold        ${await sale.totalSold()}`);
  console.log(`  ARCU burned now   ${E(burned)}  (supply fell by exactly this)`);
  console.log(`  sale reports      ${E(await sale.totalArcuBurned())} burned in total`);
  console.log(`  USDCARC left      ${U6(await usdc.balanceOf(me.address))}`);
  console.log(`  ARCU left         ${E(await arcu.balanceOf(me.address))}`);
  console.log(`  AVAX left         ${E(await ethers.provider.getBalance(me.address))}`);
  if (firstBurnAt) console.log(`\n  first ARCU burn occurred crossing licence ${firstBurnAt}`);
}
main().catch(e=>{console.error("\n  ERROR: "+e.message);process.exitCode=1});
