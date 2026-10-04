const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const USDC = (n) => ethers.parseUnits(n.toString(), 6);
const ARCU = (n) => ethers.parseEther(n.toString());
const DAY = 24 * 60 * 60;

/**
 * The invited opening window.
 *
 * The ladder starts at $50 and climbs steeply, so whoever buys first buys
 * cheapest. These tests are about the cap holding, the window closing on its
 * own, and the list being fixed once the window is open.
 */
describe("LicenceSale — first wave", function () {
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
      await usdc.mint(who.address, USDC(5_000_000));
      await usdc.connect(who).approve(await sale.getAddress(), ethers.MaxUint256);
      await arcu.connect(treasury).transfer(who.address, ARCU(50_000_000));
      await arcu.connect(who).approve(await sale.getAddress(), ethers.MaxUint256);
    }
    return { sale, licence, usdc, arcu, admin, treasury, ops, alice, bob, carol };
  }

  const buy = async (sale, who, qty) => {
    const [u, a] = await sale.quote(qty);
    return sale.connect(who).buy(qty, u, a);
  };

  it("with no wave opened, the sale is open to anyone", async () => {
    const { sale, alice } = await deploy();
    expect(await sale.waveActive()).to.equal(false);
    await buy(sale, alice, 3);
    expect(await sale.totalSold()).to.equal(3n);
  });

  it("while the wave is open, an uninvited wallet cannot buy", async () => {
    const { sale, admin, alice, bob } = await deploy();
    await sale.connect(admin).setInvited([alice.address], true);
    await sale.connect(admin).openWave(3 * DAY);

    await expect(buy(sale, bob, 1))
      .to.be.revertedWithCustomError(sale, "WaveNotInvited").withArgs(bob.address);
    await buy(sale, alice, 1);
    expect(await sale.totalSold()).to.equal(1n);
  });

  it("caps an invited wallet at 20, across several purchases", async () => {
    const { sale, admin, alice } = await deploy();
    await sale.connect(admin).setInvited([alice.address], true);
    await sale.connect(admin).openWave(3 * DAY);

    await buy(sale, alice, 12);
    await buy(sale, alice, 8);                       // exactly 20
    expect(await sale.waveBought(alice.address)).to.equal(20n);
    expect(await sale.waveRemaining(alice.address)).to.equal(0n);

    await expect(buy(sale, alice, 1))
      .to.be.revertedWithCustomError(sale, "WaveCapReached").withArgs(20n, 20n);
  });

  it("a single purchase cannot straddle the cap", async () => {
    const { sale, admin, alice } = await deploy();
    await sale.connect(admin).setInvited([alice.address], true);
    await sale.connect(admin).openWave(3 * DAY);

    await expect(buy(sale, alice, 21))
      .to.be.revertedWithCustomError(sale, "WaveCapReached");
    expect(await sale.totalSold()).to.equal(0n, "nothing partially filled");
  });

  it("the window closes by itself, and the cap stops applying", async () => {
    const { sale, admin, alice, bob } = await deploy();
    await sale.connect(admin).setInvited([alice.address], true);
    await sale.connect(admin).openWave(3 * DAY);
    await buy(sale, alice, 20);

    await time.increase(3 * DAY + 1);

    expect(await sale.waveActive()).to.equal(false);
    await buy(sale, bob, 5);                          // never invited
    await buy(sale, alice, 30);                       // past the wave cap
    expect(await sale.totalSold()).to.equal(55n);
  });

  it("the list is fixed once the window opens", async () => {
    const { sale, admin, alice, bob } = await deploy();
    await sale.connect(admin).setInvited([alice.address], true);
    await sale.connect(admin).openWave(3 * DAY);

    // the cheapest licences are being taken right now; the list must not move
    await expect(sale.connect(admin).setInvited([bob.address], true))
      .to.be.revertedWithCustomError(sale, "WaveAlreadyStarted");
    await expect(sale.connect(admin).openWave(DAY))
      .to.be.revertedWithCustomError(sale, "WaveAlreadyStarted");
  });

  it("invites can be added and withdrawn before it opens, and are counted", async () => {
    const { sale, admin, alice, bob, carol } = await deploy();
    await sale.connect(admin).setInvited([alice.address, bob.address, carol.address], true);
    expect(await sale.waveInvitedCount()).to.equal(3n);

    await sale.connect(admin).setInvited([bob.address], false);
    expect(await sale.waveInvitedCount()).to.equal(2n);
    expect(await sale.waveInvited(bob.address)).to.equal(false);

    // inviting the same wallet twice must not double-count it
    await sale.connect(admin).setInvited([alice.address], true);
    expect(await sale.waveInvitedCount()).to.equal(2n);
  });

  it("only an admin can invite or open", async () => {
    const { sale, alice, bob } = await deploy();
    await expect(sale.connect(alice).setInvited([bob.address], true))
      .to.be.revertedWithCustomError(sale, "AccessControlUnauthorizedAccount");
    await expect(sale.connect(alice).openWave(DAY))
      .to.be.revertedWithCustomError(sale, "AccessControlUnauthorizedAccount");
  });

  it("50 invited wallets at the cap take 1,000 licences and no more", async () => {
    // the number that decides the design: the next buyer should still see $150,
    // not $190, which is what happens if the wave is uncapped
    const { sale, admin } = await deploy();
    const signers = await ethers.getSigners();
    expect(Number(await sale.WAVE_CAP_PER_WALLET()) * 50).to.equal(1000);

    await sale.connect(admin).setInvited([signers[4].address], true);
    await sale.connect(admin).openWave(3 * DAY);
    await buy(sale, signers[4], 20);

    expect(await sale.priceUSD(1000)).to.equal(200n, "where an uncapped wave would leave it");
    expect(await sale.priceUSD(999)).to.equal(150n, "where a capped wave leaves it");
  });

  it("the wave does not interfere with referrals", async () => {
    const { sale, admin, alice, bob } = await deploy();
    await sale.connect(admin).setInvited([alice.address, bob.address], true);
    await sale.connect(admin).openWave(3 * DAY);

    const [u, a] = await sale.quote(2);
    await expect(sale.connect(alice).buyWithReferral(2, u, a, bob.address))
      .to.emit(sale, "Referred");
    expect(await sale.waveBought(alice.address)).to.equal(2n);
  });
});
