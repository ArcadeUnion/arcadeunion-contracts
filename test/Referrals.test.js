const { expect } = require("chai");
const { ethers } = require("hardhat");

const ARCU = (n) => ethers.parseEther(n.toString());
const USDC = (n) => ethers.parseUnits(n.toString(), 6);

async function deploy() {
  const [deployer, admin, treasury, ops, alice, bob, carol] = await ethers.getSigners();
  const Token = await ethers.getContractFactory("ArcadeUnionToken");
  const arcu = await Token.deploy(treasury.address, admin.address);
  const Usdc = await ethers.getContractFactory("USDCARC");
  const usdc = await Usdc.deploy();
  const Lic = await ethers.getContractFactory("FounderNodeLicence");
  const licence = await Lic.deploy(admin.address, "https://arcadeunion.com/licence/");
  const Sale = await ethers.getContractFactory("LicenceSale");
  const sale = await Sale.deploy(await licence.getAddress(), await arcu.getAddress(),
    await usdc.getAddress(), treasury.address, ops.address, admin.address);
  await licence.connect(admin).grantRole(await licence.MINTER_ROLE(), await sale.getAddress());

  for (const who of [alice, bob, carol]) {
    await usdc.mint(who.address, USDC(50_000_000));
    await usdc.connect(who).approve(await sale.getAddress(), ethers.MaxUint256);
  }
  return { arcu, usdc, licence, sale, admin, treasury, alice, bob, carol };
}

const buy = async (f, who, qty) => {
  const [u, a] = await f.sale.quote(qty);
  return f.sale.connect(who).buy(qty, u, a);
};
const buyRef = async (f, who, qty, referrer) => {
  const [u, a] = await f.sale.quote(qty);
  return f.sale.connect(who).buyWithReferral(qty, u, a, referrer);
};

describe("licence referrals", () => {
  it("credits an existing holder when their code is used", async () => {
    const f = await deploy();
    await buy(f, f.alice, 1);                       // alice becomes a holder
    await expect(buyRef(f, f.bob, 5, f.alice.address))
      .to.emit(f.sale, "Referred")
      .withArgs(f.alice.address, f.bob.address, 5, anyUint, 5);
    expect(await f.sale.referredQty(f.alice.address)).to.equal(5);
  });

  it("the credited USD value covers the whole purchase, not just the cash half", async () => {
    const f = await deploy();
    await buy(f, f.alice, 1);
    const qty = 10;
    const [usdcDue] = await f.sale.quote(qty);
    const tx = await buyRef(f, f.bob, qty, f.alice.address);
    const rc = await tx.wait();
    const ev = rc.logs.map(l => { try { return f.sale.interface.parseLog(l); } catch { return null; } })
                      .find(e => e && e.name === "Referred");
    // before the ARCU switch the whole price is USDC, so the two agree exactly
    expect(ev.args.usdValue6).to.equal(usdcDue);
  });

  it("credits a referrer who holds no licence — a member can refer friends", async () => {
    const f = await deploy();
    expect(await f.licence.balanceOf(f.carol.address)).to.equal(0);

    await expect(buyRef(f, f.bob, 3, f.carol.address))
      .to.emit(f.sale, "Purchased")
      .and.to.emit(f.sale, "Referred");
    expect(await f.licence.balanceOf(f.bob.address)).to.equal(3);
    expect(await f.sale.referredQty(f.carol.address)).to.equal(3);
  });

  it("attribution is not payment — the contract moves nothing for a referral", async () => {
    const f = await deploy();
    const before = await f.arcu.balanceOf(f.carol.address);
    await buyRef(f, f.bob, 3, f.carol.address);
    expect(await f.arcu.balanceOf(f.carol.address)).to.equal(before,
      "the 5% is computed and settled off-chain, so eligibility can be judged there");
    expect(await f.licence.balanceOf(f.carol.address)).to.equal(0);
  });

  it("ignores self-referral", async () => {
    const f = await deploy();
    await buy(f, f.alice, 1);
    await expect(buyRef(f, f.alice, 4, f.alice.address)).to.not.emit(f.sale, "Referred");
    expect(await f.sale.referredQty(f.alice.address)).to.equal(0);
  });

  it("ignores the zero address", async () => {
    const f = await deploy();
    await expect(buyRef(f, f.bob, 2, ethers.ZeroAddress)).to.not.emit(f.sale, "Referred");
  });

  it("plain buy() credits nobody and behaves exactly as before", async () => {
    const f = await deploy();
    await buy(f, f.alice, 1);
    await expect(buy(f, f.bob, 3)).to.emit(f.sale, "Purchased").and.not.to.emit(f.sale, "Referred");
  });

  it("caps a referrer, crediting the remainder partially and then nothing", async () => {
    const f = await deploy();
    await buy(f, f.alice, 1);
    const cap = Number(await f.sale.MAX_REFERRED_PER_REFERRER());

    // burn down to 40 remaining
    let credited = 0;
    while (credited < cap - 40) {
      const n = Math.min(200, cap - 40 - credited);
      await buyRef(f, f.bob, n, f.alice.address);
      credited += n;
    }
    expect(await f.sale.referralRoom(f.alice.address)).to.equal(40);

    // a 100 purchase can only take the last 40
    await expect(buyRef(f, f.bob, 100, f.alice.address))
      .to.emit(f.sale, "Referred")
      .withArgs(f.alice.address, f.bob.address, 40, anyUint, cap);
    expect(await f.sale.referralRoom(f.alice.address)).to.equal(0);

    // and nothing after that — but the sale still goes through
    await expect(buyRef(f, f.bob, 10, f.alice.address))
      .to.emit(f.sale, "Purchased").and.not.to.emit(f.sale, "Referred");
    expect(await f.sale.referredQty(f.alice.address)).to.equal(cap);
  });

  it("a partial credit values only the credited share", async () => {
    const f = await deploy();
    await buy(f, f.alice, 1);
    const cap = Number(await f.sale.MAX_REFERRED_PER_REFERRER());
    let credited = 0;
    while (credited < cap - 10) {
      const n = Math.min(200, cap - 10 - credited);
      await buyRef(f, f.bob, n, f.alice.address);
      credited += n;
    }
    const qty = 50;
    const [usdcDue] = await f.sale.quote(qty);
    const tx = await buyRef(f, f.bob, qty, f.alice.address);
    const rc = await tx.wait();
    const ev = rc.logs.map(l => { try { return f.sale.interface.parseLog(l); } catch { return null; } })
                      .find(e => e && e.name === "Referred");
    expect(ev.args.qty).to.equal(10);
    // 10 of 50 credited, so a fifth of the purchase value
    expect(ev.args.usdValue6).to.equal(usdcDue / 5n);
  });

  it("referrals do not change what anybody pays", async () => {
    const f = await deploy();
    await buy(f, f.alice, 1);
    const [plainU] = await f.sale.quote(10);
    const before = await f.usdc.balanceOf(f.bob.address);
    await buyRef(f, f.bob, 10, f.alice.address);
    expect(before - (await f.usdc.balanceOf(f.bob.address))).to.equal(plainU);
  });

  it("several referrers accrue independently", async () => {
    const f = await deploy();
    await buy(f, f.alice, 1);
    await buy(f, f.carol, 1);
    await buyRef(f, f.bob, 7, f.alice.address);
    await buyRef(f, f.bob, 3, f.carol.address);
    expect(await f.sale.referredQty(f.alice.address)).to.equal(7);
    expect(await f.sale.referredQty(f.carol.address)).to.equal(3);
  });
});

// chai-style matcher placeholder for "any uint"
const anyUint = require("@nomicfoundation/hardhat-chai-matchers/withArgs").anyUint;
