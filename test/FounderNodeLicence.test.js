const { expect } = require("chai");
const { ethers } = require("hardhat");

/**
 * The licence transfer lock.
 *
 * A licence cannot move between wallets until the sale sells out. The tests that
 * matter are not "does it block a transfer" but the three ways the pattern goes
 * wrong: blocking the mint as well, needing an admin to notice the sellout, and
 * leaving holders stranded if the sale never completes.
 */
describe("FounderNodeLicence — transfer lock", function () {
  async function deploy() {
    const [deployer, admin, minter, alice, bob] = await ethers.getSigners();
    const Lic = await ethers.getContractFactory("FounderNodeLicence");
    const licence = await Lic.deploy(admin.address, "https://arcadeunion.com/licence/");
    await licence.connect(admin).grantRole(await licence.MINTER_ROLE(), minter.address);
    return { licence, deployer, admin, minter, alice, bob };
  }

  /** Mint the whole sale allocation in chunks that fit in a block. */
  async function sellOut(licence, minter, to) {
    const supply = Number(await licence.SALE_SUPPLY());
    let left = supply - Number(await licence.saleMinted());
    while (left > 0) {
      const n = Math.min(left, 500);
      await licence.connect(minter).mintSale(to, n);
      left -= n;
    }
  }

  // --- the lock is on, and only on transfers ------------------------------

  it("starts locked", async () => {
    const { licence } = await deploy();
    expect(await licence.transfersOpen()).to.equal(false);
  });

  it("still mints while locked — both pools", async () => {
    const { licence, admin, minter, alice } = await deploy();
    await licence.connect(minter).mintSale(alice.address, 3);
    await licence.connect(admin).mintReserved(alice.address, 2);
    expect(await licence.balanceOf(alice.address)).to.equal(5);
    expect(await licence.transfersOpen()).to.equal(false);
  });

  it("refuses a wallet-to-wallet transfer while locked", async () => {
    const { licence, minter, alice, bob } = await deploy();
    await licence.connect(minter).mintSale(alice.address, 1);

    await expect(licence.connect(alice).transferFrom(alice.address, bob.address, 1))
      .to.be.revertedWithCustomError(licence, "TransfersLocked");
    await expect(licence.connect(alice)["safeTransferFrom(address,address,uint256)"](
      alice.address, bob.address, 1)).to.be.revertedWithCustomError(licence, "TransfersLocked");

    expect(await licence.ownerOf(1)).to.equal(alice.address);
  });

  it("refuses a transfer made by an approved operator too", async () => {
    const { licence, minter, alice, bob } = await deploy();
    await licence.connect(minter).mintSale(alice.address, 1);
    await licence.connect(alice).setApprovalForAll(bob.address, true);

    // approving is allowed; acting on it is not
    await expect(licence.connect(bob).transferFrom(alice.address, bob.address, 1))
      .to.be.revertedWithCustomError(licence, "TransfersLocked");
    expect(await licence.isApprovedForAll(alice.address, bob.address)).to.equal(true);
  });

  // --- it opens by itself -------------------------------------------------

  it("opens the moment the last sale licence is minted, with no admin call", async () => {
    const { licence, minter, alice, bob } = await deploy();
    await sellOut(licence, minter, alice.address);

    expect(await licence.saleMinted()).to.equal(await licence.SALE_SUPPLY());
    expect(await licence.transfersOpen()).to.equal(true);

    await licence.connect(alice).transferFrom(alice.address, bob.address, 1);
    expect(await licence.ownerOf(1)).to.equal(bob.address);
  });

  it("announces the sellout unlock, so nothing has to poll a view", async () => {
    const { licence, minter, alice } = await deploy();
    const supply = Number(await licence.SALE_SUPPLY());
    let left = supply;
    while (left > 500) {
      const n = Math.min(left - 500, 500);
      await licence.connect(minter).mintSale(alice.address, n);
      left -= n;
    }
    // the mint that completes the allocation is the one that should announce it
    await expect(licence.connect(minter).mintSale(alice.address, left))
      .to.emit(licence, "TransfersOpened").withArgs(true);
  });

  it("the reserve alone does not open transfers", async () => {
    const { licence, admin, alice } = await deploy();
    await licence.connect(admin).mintReserved(alice.address, 500);
    expect(await licence.reservedMinted()).to.equal(500);
    expect(await licence.transfersOpen()).to.equal(false);
  });

  // --- the escape hatch ---------------------------------------------------

  it("an admin can open early, so a stalled sale does not soulbind everyone", async () => {
    const { licence, admin, minter, alice, bob } = await deploy();
    await licence.connect(minter).mintSale(alice.address, 9);   // sale stalls

    await expect(licence.connect(admin).openTransfers())
      .to.emit(licence, "TransfersOpened").withArgs(false);

    expect(await licence.transfersOpen()).to.equal(true);
    await licence.connect(alice).transferFrom(alice.address, bob.address, 1);
    expect(await licence.ownerOf(1)).to.equal(bob.address);
  });

  it("only an admin can open early", async () => {
    const { licence, alice } = await deploy();
    await expect(licence.connect(alice).openTransfers())
      .to.be.revertedWithCustomError(licence, "AccessControlUnauthorizedAccount");
  });

  it("opening is one way — there is no close, and it cannot be opened twice", async () => {
    const { licence, admin, minter, alice, bob } = await deploy();
    await licence.connect(minter).mintSale(alice.address, 2);
    await licence.connect(admin).openTransfers();

    await expect(licence.connect(admin).openTransfers())
      .to.be.revertedWithCustomError(licence, "TransfersAlreadyOpen");

    // no function on the contract can put the lock back
    expect(licence.interface.fragments.filter((f) =>
      f.type === "function" && /close|lock|pause|freeze/i.test(f.name)).length).to.equal(0);

    // and it stays open across further minting
    await licence.connect(minter).mintSale(bob.address, 1);
    expect(await licence.transfersOpen()).to.equal(true);
  });

  it("cannot be opened early once the sale has already opened it", async () => {
    const { licence, admin, minter, alice } = await deploy();
    await sellOut(licence, minter, alice.address);
    await expect(licence.connect(admin).openTransfers())
      .to.be.revertedWithCustomError(licence, "TransfersAlreadyOpen");
  });

  // --- the lock changes nothing else --------------------------------------

  it("supply accounting is unaffected by the lock", async () => {
    const { licence, admin, minter, alice } = await deploy();
    await licence.connect(minter).mintSale(alice.address, 10);
    await licence.connect(admin).mintReserved(alice.address, 4);
    expect(await licence.totalSupply()).to.equal(14);
    expect(await licence.saleRemaining()).to.equal(11_490);
    expect(await licence.reserveRemaining()).to.equal(496);
  });
});
