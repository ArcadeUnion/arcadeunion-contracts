const { ethers } = require("hardhat");
async function main() {
  const [d, admin, treasury, nodes, games, eco] = await ethers.getSigners();

  const Token = await ethers.getContractFactory("ArcadeUnionToken");
  const token = await Token.deploy(treasury.address, admin.address);
  const tRc = await token.deploymentTransaction().wait();

  const genesis = (await ethers.provider.getBlock("latest")).timestamp;
  const Ctrl = await ethers.getContractFactory("EmissionController");
  const ctrl = await Ctrl.deploy(await token.getAddress(), nodes.address,
    games.address, eco.address, genesis, admin.address);
  const cRc = await ctrl.deploymentTransaction().wait();

  const grant = await (await token.connect(admin).grantRole(
    await token.MINTER_ROLE(), await ctrl.getAddress())).wait();

  // a representative mint
  await ethers.provider.send("evm_increaseTime", [86400 * 30]);
  await ethers.provider.send("evm_mine");
  const mint = await (await ctrl.mint()).wait();

  const transfer = await (await token.connect(treasury).transfer(d.address, 1n)).wait();

  const rows = [
    ["ArcadeUnionToken deploy", tRc.gasUsed],
    ["EmissionController deploy", cRc.gasUsed],
    ["grantRole(MINTER)", grant.gasUsed],
    ["", 0n],
    ["mint() — one call", mint.gasUsed],
    ["transfer()", transfer.gasUsed],
  ];
  let total = tRc.gasUsed + cRc.gasUsed + grant.gasUsed;
  for (const [n, g] of rows) {
    if (!n) { console.log(); continue; }
    console.log(`${n.padEnd(30)} ${g.toString().padStart(10)} gas`);
  }
  console.log(`${"TOTAL one-off deployment".padEnd(30)} ${total.toString().padStart(10)} gas`);

  // bytecode sizes vs the 24,576-byte limit
  const tCode = await ethers.provider.getCode(await token.getAddress());
  const cCode = await ethers.provider.getCode(await ctrl.getAddress());
  console.log(`\nbytecode: token ${(tCode.length-2)/2} bytes, controller ${(cCode.length-2)/2} bytes (limit 24576)`);
}
main().catch(e => { console.error(e); process.exit(1); });
