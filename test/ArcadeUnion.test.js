const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const ARCU = (n) => ethers.parseEther(n.toString());
const CAP = ARCU(20_000_000_000n);
const PREMINT = ARCU(2_000_000_000n);
const YEAR = 365n * 24n * 60n * 60n;

async function deploy() {
  const [deployer, admin, treasury, nodes, games, eco, alice, bob] =
    await ethers.getSigners();

  const Token = await ethers.getContractFactory("ArcadeUnionToken");
  const token = await Token.deploy(treasury.address, admin.address);

  const genesis = BigInt(await time.latest()) + 100n;
  const Ctrl = await ethers.getContractFactory("EmissionController");
  const ctrl = await Ctrl.deploy(
    await token.getAddress(), nodes.address, games.address, eco.address,
    genesis, admin.address
  );

  const MINTER = await token.MINTER_ROLE();
  await token.connect(admin).grantRole(MINTER, await ctrl.getAddress());

  return { token, ctrl, genesis, MINTER,
           deployer, admin, treasury, nodes, games, eco, alice, bob };
}

describe("ArcadeUnionToken", function () {
  it("has the agreed identity and cap", async () => {
    const { token } = await deploy();
    expect(await token.name()).to.equal("Arcade Union Token");
    expect(await token.symbol()).to.equal("ARCU");
    expect(await token.decimals()).to.equal(18n);
    expect(await token.cap()).to.equal(CAP);
    expect(await token.MAX_SUPPLY()).to.equal(CAP);
  });

  it("pre-mints exactly 2B to the treasury and nothing else", async () => {
    const { token, treasury } = await deploy();
    expect(await token.balanceOf(treasury.address)).to.equal(PREMINT);
    expect(await token.totalSupply()).to.equal(PREMINT);
  });

  it("rejects a zero treasury or admin at construction", async () => {
    const [, admin, treasury] = await ethers.getSigners();
    const Token = await ethers.getContractFactory("ArcadeUnionToken");
    await expect(Token.deploy(ethers.ZeroAddress, admin.address))
      .to.be.revertedWithCustomError(Token, "ZeroAddress");
    await expect(Token.deploy(treasury.address, ethers.ZeroAddress))
      .to.be.revertedWithCustomError(Token, "ZeroAddress");
  });

  // --- the checklist ---------------------------------------------------

  it("CHECKLIST mint 1,000 ARCU — succeeds for a minter", async () => {
    const { token, admin, alice, MINTER } = await deploy();
    await token.connect(admin).grantRole(MINTER, admin.address);
    await token.connect(admin).mint(alice.address, ARCU(1000));
    expect(await token.balanceOf(alice.address)).to.equal(ARCU(1000));
  });

  it("CHECKLIST transfer ARCU — succeeds", async () => {
    const { token, treasury, alice } = await deploy();
    await token.connect(treasury).transfer(alice.address, ARCU(500));
    expect(await token.balanceOf(alice.address)).to.equal(ARCU(500));
  });

  it("CHECKLIST burn ARCU — reduces total supply, not just the balance", async () => {
    const { token, treasury } = await deploy();
    const before = await token.totalSupply();
    await token.connect(treasury).burn(ARCU(1_000_000));
    expect(await token.totalSupply()).to.equal(before - ARCU(1_000_000));
    expect(await token.balanceOf(treasury.address)).to.equal(PREMINT - ARCU(1_000_000));
  });

  it("CHECKLIST minting beyond 20B MUST FAIL", async () => {
    const { token, admin, alice, MINTER } = await deploy();
    await token.connect(admin).grantRole(MINTER, admin.address);
    // 18B is exactly the headroom; one wei more must revert.
    await token.connect(admin).mint(alice.address, CAP - PREMINT);
    expect(await token.totalSupply()).to.equal(CAP);
    await expect(token.connect(admin).mint(alice.address, 1n))
      .to.be.revertedWithCustomError(token, "ERC20ExceededCap");
  });

  it("CHECKLIST unauthorised mint MUST FAIL", async () => {
    const { token, alice } = await deploy();
    await expect(token.connect(alice).mint(alice.address, ARCU(1)))
      .to.be.revertedWithCustomError(token, "AccessControlUnauthorizedAccount");
  });

  it("CHECKLIST mint authority can be removed", async () => {
    const { token, admin, ctrl, MINTER } = await deploy();
    const ctrlAddr = await ctrl.getAddress();
    expect(await token.hasRole(MINTER, ctrlAddr)).to.equal(true);

    // Move past genesis so there is genuinely something owed; otherwise mint()
    // would revert with NothingToMint before reaching the token's access check.
    const genesis = await ctrl.genesis();
    await time.setNextBlockTimestamp(genesis + 365n * 24n * 60n * 60n);
    await token.connect(admin).revokeRole(MINTER, ctrlAddr);
    expect(await token.hasRole(MINTER, ctrlAddr)).to.equal(false);
    await expect(ctrl.mint()).to.be.revertedWithCustomError(
      token, "AccessControlUnauthorizedAccount");
  });

  it("has no pause function and no way to raise the cap", async () => {
    const { token } = await deploy();
    const names = token.interface.fragments
      .filter((f) => f.type === "function").map((f) => f.name);
    expect(names).to.not.include("pause");
    expect(names).to.not.include("unpause");
    expect(names.some((n) => /setCap|raiseCap|updateCap|setMaxSupply/i.test(n)))
      .to.equal(false);
  });

  it("the deployer holds no privileges once deployed", async () => {
    const { token, deployer } = await deploy();
    const ADMIN = await token.DEFAULT_ADMIN_ROLE();
    expect(await token.hasRole(ADMIN, deployer.address)).to.equal(false);
    expect(await token.balanceOf(deployer.address)).to.equal(0n);
  });
});

describe("EmissionController", function () {
  it("emits nothing before genesis", async () => {
    const { ctrl, genesis } = await deploy();
    expect(await ctrl.cumulativeEmissionAt(genesis - 1n)).to.equal(0n);
    expect(await ctrl.cumulativeEmissionAt(genesis)).to.equal(0n);
  });

  it("matches the model at every year boundary", async () => {
    const { ctrl, genesis } = await deploy();
    const t = await ctrl.annualTable();
    let cum = 0n;
    for (let y = 0; y < 30; y++) {
      cum += t[y];
      const at = await ctrl.cumulativeEmissionAt(genesis + YEAR * BigInt(y + 1));
      expect(at).to.equal(cum);
    }
    expect(cum).to.equal(await ctrl.TOTAL_EMISSION());
  });

  it("year one releases 4.5B and tapers thereafter", async () => {
    const { ctrl } = await deploy();
    const t = await ctrl.annualTable();
    expect(t[0]).to.equal(ARCU(4_500_000_000n));
    expect(t[1]).to.equal(ARCU(3_600_000_000n));
    expect(t[2]).to.equal(ARCU(2_700_000_000n));
    expect(t[3]).to.equal(ARCU(1_800_000_000n));
    expect(t[4]).to.equal(ARCU(1_350_000_000n));
    // Tail: each year is 75% of the one before, and never zero.
    //
    // Tolerance of 1 wei is correct, not a fudge. Each table entry is the exact
    // geometric value rounded once, rather than 75% of the PREVIOUS ROUNDED entry.
    // That is deliberate: rounding the exact series avoids compounding drift over
    // 30 years, at the cost of consecutive entries differing by up to a wei from
    // a naive chained multiplication.
    for (let y = 5; y < 30; y++) {
      const expected = (t[y - 1] * 75n) / 100n;
      const diff = t[y] > expected ? t[y] - expected : expected - t[y];
      expect(diff).to.be.lessThanOrEqual(1n);
      expect(t[y]).to.be.greaterThan(0n);
    }
  });

  it("is linear inside a year", async () => {
    const { ctrl, genesis } = await deploy();
    const t = await ctrl.annualTable();
    const half = await ctrl.cumulativeEmissionAt(genesis + YEAR / 2n);
    expect(half).to.equal(t[0] / 2n);
  });

  it("never exceeds the schedule after year 30", async () => {
    const { ctrl, genesis } = await deploy();
    const total = await ctrl.TOTAL_EMISSION();
    expect(await ctrl.cumulativeEmissionAt(genesis + YEAR * 30n)).to.equal(total);
    expect(await ctrl.cumulativeEmissionAt(genesis + YEAR * 100n)).to.equal(total);
  });

  it("splits each mint 6:2:1 with no wei stranded", async () => {
    const { ctrl, token, genesis, nodes, games, eco } = await deploy();
    await time.setNextBlockTimestamp(genesis + YEAR);
    await ctrl.mint();
    const owed = await ctrl.totalEmitted();   // exactly one year's emission

    const n = await token.balanceOf(nodes.address);
    const g = await token.balanceOf(games.address);
    const e = await token.balanceOf(eco.address);

    expect(n + g + e).to.equal(owed);            // nothing lost
    expect(g).to.equal((owed * 2n) / 9n);
    expect(e).to.equal(owed / 9n);
    expect(n).to.be.greaterThanOrEqual((owed * 6n) / 9n); // absorbs remainder
  });

  it("is permissionless, and owes nothing immediately after a mint", async () => {
    const { ctrl, genesis, alice } = await deploy();
    await time.setNextBlockTimestamp(genesis + YEAR);
    await ctrl.connect(alice).mint();               // any account may call
    expect(await ctrl.mintable()).to.equal(0n);     // same block: nothing left
  });

  it("reverts when nothing is owed", async () => {
    const { ctrl } = await deploy();                // still before genesis
    await expect(ctrl.mint()).to.be.revertedWithCustomError(ctrl, "NothingToMint");
  });

  it("a missed period self-corrects rather than being lost", async () => {
    const { ctrl, genesis } = await deploy();
    await time.setNextBlockTimestamp(genesis + YEAR * 3n);     // nobody called for 3 years
    await ctrl.mint();
    const t = await ctrl.annualTable();
    expect(await ctrl.totalEmitted()).to.equal(t[0] + t[1] + t[2]);
    expect(await ctrl.totalEmitted()).to.equal(ARCU(10_800_000_000n));
  });

  it("frequent minting and one lump mint reach the same total", async () => {
    const a = await deploy();
    for (let i = 1; i <= 12; i++) {
      await time.setNextBlockTimestamp(a.genesis + (YEAR * BigInt(i)) / 12n);
      await a.ctrl.mint();
    }
    const drip = await a.ctrl.totalEmitted();

    const b = await deploy();
    await time.setNextBlockTimestamp(b.genesis + YEAR);
    await b.ctrl.mint();
    const lump = await b.ctrl.totalEmitted();

    // Identical to within rounding dust, and dust must be tiny.
    const diff = drip > lump ? drip - lump : lump - drip;
    expect(diff).to.be.lessThan(ARCU(1));
  });

  it("THE BIG ONE: 30 years of minting never breaches the cap", async () => {
    const { ctrl, token, genesis } = await deploy();
    for (let y = 1; y <= 30; y++) {
      await time.setNextBlockTimestamp(genesis + YEAR * BigInt(y));
      await ctrl.mint();
      expect(await token.totalSupply()).to.be.lessThanOrEqual(CAP);
    }
    const supply = await token.totalSupply();
    expect(supply).to.equal(PREMINT + (await ctrl.TOTAL_EMISSION()));
    expect(supply).to.be.lessThan(CAP);

    // Past the end of the schedule, nothing further is mintable, ever.
    await time.setNextBlockTimestamp(genesis + YEAR * 60n);
    await expect(ctrl.mint()).to.be.revertedWithCustomError(ctrl, "NothingToMint");

    const dust = CAP - supply;
    console.log(`        cap headroom left unminted: ${ethers.formatEther(dust)} ARCU`);
  });
});
