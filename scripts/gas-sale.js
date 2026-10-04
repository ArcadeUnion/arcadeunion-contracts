const { ethers } = require("hardhat");
async function main() {
  const [d, admin, treasury, ops] = await ethers.getSigners();
  const g = [];
  const U = await ethers.getContractFactory("USDCARC");
  const usdc = await U.deploy(); g.push(["USDCARC (testnet only)", (await usdc.deploymentTransaction().wait()).gasUsed]);
  const T = await ethers.getContractFactory("ArcadeUnionToken");
  const arcu = await T.deploy(treasury.address, admin.address);
  const L = await ethers.getContractFactory("FounderNodeLicence");
  const lic = await L.deploy(admin.address, "https://arcadeunion.com/licence/");
  g.push(["FounderNodeLicence", (await lic.deploymentTransaction().wait()).gasUsed]);
  const S = await ethers.getContractFactory("LicenceSale");
  const sale = await S.deploy(await lic.getAddress(), await arcu.getAddress(), await usdc.getAddress(),
    treasury.address, ops.address, admin.address);
  g.push(["LicenceSale", (await sale.deploymentTransaction().wait()).gasUsed]);
  g.push(["grantRole(MINTER on licence)", (await (await lic.connect(admin).grantRole(await lic.MINTER_ROLE(), await sale.getAddress())).wait()).gasUsed]);
  g.push(["setArcuPerUsd", (await (await sale.connect(admin).setArcuPerUsd(ethers.parseEther("1000"))).wait()).gasUsed]);

  await usdc.mint(d.address, 10n**12n);
  await usdc.approve(await sale.getAddress(), ethers.MaxUint256);
  const [u] = await sale.quote(1);
  g.push(["buy(1)", (await (await sale.buy(1, u, 0)).wait()).gasUsed]);
  const [u10] = await sale.quote(10);
  g.push(["buy(10)", (await (await sale.buy(10, u10, 0)).wait()).gasUsed]);
  const [u50] = await sale.quote(50);
  g.push(["buy(50)", (await (await sale.buy(50, u50, 0)).wait()).gasUsed]);
  const [u100] = await sale.quote(100);
  g.push(["buy(100)", (await (await sale.buy(100, u100, 0)).wait()).gasUsed]);
  const [u200] = await sale.quote(200);
  g.push(["buy(200) - max per tx", (await (await sale.buy(200, u200, 0)).wait()).gasUsed]);

  let deployTotal = 0n;
  for (const [n, v] of g) { console.log(`  ${n.padEnd(30)} ${v.toString().padStart(10)} gas`); if (n.includes("Mock")||n.includes("Licence")||n.includes("Sale")) deployTotal += v; }
  console.log(`  ${"DEPLOY SUBTOTAL".padEnd(30)} ${deployTotal.toString().padStart(10)} gas`);
  for (const [nm, addr] of [["licence", await lic.getAddress()], ["sale", await sale.getAddress()]]) {
    const code = await ethers.provider.getCode(addr);
    console.log(`  bytecode ${nm}: ${(code.length-2)/2} bytes (limit 24576)`);
  }
}
main().catch(e => { console.error(e); process.exit(1); });
