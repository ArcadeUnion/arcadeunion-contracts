const { ethers } = require("hardhat");
const U6 = v => Number(ethers.formatUnits(v,6)).toLocaleString("en-GB",{maximumFractionDigits:0});
const E = v => Number(ethers.formatEther(v)).toLocaleString("en-GB",{maximumFractionDigits:4});

async function main(){
  const sale = await ethers.getContractAt("LicenceSale", process.env.SALE);
  const usdc = await ethers.getContractAt("USDCARC", process.env.USDCARC_TOKEN);
  const arcu = await ethers.getContractAt("ArcadeUnionToken", process.env.ARCU_TOKEN);
  const [me] = await ethers.getSigners();

  const sold = Number(await sale.totalSold());
  const TARGET = 2010;                      // just past the switch, to trigger the burn
  const need = TARGET - sold;
  const MAX = Number(await sale.MAX_PER_TX());
  const txs = Math.ceil(need / MAX);

  // Walk the ladder to total the cost, mirroring quote() without gas limits.
  let usdOnly = 0n, split = 0n, s = BigInt(sold);
  const SWITCH = await sale.ARCU_SWITCH_AT(), TR = await sale.TRANCHE();
  let remaining = BigInt(need);
  while (remaining > 0n) {
    let take = TR - (s % TR);
    if (take > remaining) take = remaining;
    if (s < SWITCH && s + take > SWITCH) take = SWITCH - s;
    const amt = (await sale.priceUSD(s)) * take * 1000000n;
    if (s < SWITCH) usdOnly += amt; else split += amt;
    s += take; remaining -= take;
  }
  const arcuValue = split / 2n;
  const usdcNeeded = usdOnly + (split - arcuValue);
  const arcuNeeded = (arcuValue * (await sale.arcuPerUsd())) / 1000000n;

  const usdcHave = await usdc.balanceOf(me.address);
  const arcuHave = await arcu.balanceOf(me.address);
  const avaxHave = await ethers.provider.getBalance(me.address);
  const base = (await ethers.provider.getBlock("latest")).baseFeePerGas ?? 0n;

  const GAS_PER_TX = 5_204_712n;             // measured on-chain for buy(200)
  const gasTotal = GAS_PER_TX * BigInt(txs);
  const feeNow = gasTotal * (base === 0n ? 1n : base);

  console.log(`\n  GOAL: reach licence ${TARGET} (${need} more, ${txs} transactions of up to ${MAX})\n`);
  console.log(`  ${"".padEnd(18)}${"NEED".padStart(18)}${"HAVE".padStart(20)}   VERDICT`);
  console.log("  " + "-".repeat(70));
  const row = (n, need, have, fmt, ok) =>
    console.log(`  ${n.padEnd(18)}${fmt(need).padStart(18)}${fmt(have).padStart(20)}   ${ok ? "OK" : "SHORT"}`);
  row("USDCARC", usdcNeeded, usdcHave, U6, usdcHave >= usdcNeeded);
  row("ARCU (to burn)", arcuNeeded, arcuHave, E, arcuHave >= arcuNeeded);
  row("AVAX (gas)", feeNow, avaxHave, E, avaxHave >= feeNow);
  console.log("  " + "-".repeat(70));

  console.log(`\n  Gas detail:`);
  console.log(`    ${txs} txs x ${GAS_PER_TX.toLocaleString()} gas = ${gasTotal.toLocaleString()} gas total`);
  console.log(`    Fuji base fee right now: ${Number(base)/1e9} nAVAX`);
  console.log(`    cost at that rate      : ${E(feeNow)} AVAX`);
  for (const g of [1, 25, 50]) {
    const c = gasTotal * BigInt(g) * 1_000_000_000n;   // g nAVAX, expressed in wei
    console.log(`    if base fee were ${String(g).padStart(2)} nAVAX: ${E(c)} AVAX  ${avaxHave >= c ? "(affordable)" : "(NOT affordable)"}`);
  }
  if (arcuHave < arcuNeeded) {
    const treasuryBal = await arcu.balanceOf(process.env.TREASURY_ADDRESS);
    console.log(`\n  ARCU is the blocker. The 2B pre-mint went to the TREASURY wallet,`);
    console.log(`  not the deployer. Treasury holds ${E(treasuryBal)} ARCU.`);
    console.log(`  Transfer ${E(arcuNeeded)} (plus headroom) from treasury to ${me.address}.`);
  }
}
main().catch(e=>{console.error(e.message);process.exitCode=1});
