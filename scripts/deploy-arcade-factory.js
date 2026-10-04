/**
 * Deploy GameTokenFactory to Arcade Union Network, then prove it works by
 * creating a real game token through it.
 *
 *   npx hardhat run scripts/deploy-arcade-factory.js --network arcadeunion
 *
 * Needs an SSH tunnel to the devnet:  ssh -L 9654:127.0.0.1:9654 <server>
 */
const { ethers } = require("hardhat");

async function main() {
  const [dep] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log(`  chain ${net.chainId}  deployer ${dep.address}`);
  console.log(`  balance ${ethers.formatEther(await ethers.provider.getBalance(dep.address))} ARCU\n`);
  if (net.chainId !== 242424n) throw new Error(`expected chain 242424, got ${net.chainId}`);

  const F = await ethers.getContractFactory("GameTokenFactory");
  const factory = await F.deploy();
  await factory.waitForDeployment();
  const fAddr = await factory.getAddress();
  console.log(`  GameTokenFactory  ${fAddr}`);

  // Prove it end to end with a real token.
  const tx = await factory.createToken(
    "Pixel Racers Fuel", "RACE", 100_000_000n, dep.address, "Pixel Racers");
  const r = await tx.wait();
  const ev = r.logs.map((l) => { try { return factory.interface.parseLog(l); } catch { return null; } })
                   .find((e) => e && e.name === "GameTokenCreated");
  const t = await ethers.getContractAt("GameToken", ev.args.token);

  console.log(`  GameToken         ${ev.args.token}`);
  console.log(`    ${await t.name()} (${await t.symbol()})  game: ${await t.gameName()}`);
  console.log(`    supply ${ethers.formatEther(await t.totalSupply())}`);
  console.log(`    owner balance ${ethers.formatEther(await t.balanceOf(dep.address))}`);
  console.log(`    isFactoryToken ${await factory.isFactoryToken(ev.args.token)}`);
  console.log(`    gas: factory deploy + createToken = ${r.gasUsed} for the token`);
  console.log(`\n  ARCU spent on gas: ${ethers.formatEther(
    (await ethers.provider.getBalance(dep.address)) * -1n + ethers.parseEther("1000000"))}`);
}
main().catch((e) => { console.error("ERROR:", e.message); process.exitCode = 1; });
