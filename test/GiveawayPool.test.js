const { expect } = require("chai");
const { ethers } = require("hardhat");

/**
 * The giveaway pool.
 *
 * 500 licences, one per wallet, for operators of existing node networks. The
 * tests that matter are not "does it mint" but the ways a third pool goes wrong:
 * one pool reaching into another, an admin holding powers it was never granted,
 * a batch that half-succeeds, a per-wallet limit that a transfer resets, and a
 * giveaway that lifts the transfer lock the sale is supposed to control.
 */
describe("FounderNodeLicence — giveaway pool", function () {
  async function deploy() {
    const [deployer, admin, minter, giver, alice, bob, carol] = await ethers.getSigners();
    const Lic = await ethers.getContractFactory("FounderNodeLicence");
    const licence = await Lic.deploy(admin.address, "https://arcadeunion.com/licence/");
    await licence.connect(admin).grantRole(await licence.MINTER_ROLE(), minter.address);
    await licence.connect(admin).grantRole(await licence.GIVEAWAY_MINTER_ROLE(), giver.address);
    return { licence, deployer, admin, minter, giver, alice, bob, carol };
  }

  async function sellOut(licence, minter, to) {
    let left = Number(await licence.SALE_SUPPLY()) - Number(await licence.saleMinted());
    while (left > 0) {
      const n = Math.min(left, 500);
      await licence.connect(minter).mintSale(to, n);
      left -= n;
    }
  }

  // --- the pools add up ----------------------------------------------------

  it("THE INVARIANT: the three pools sum to exactly MAX_SUPPLY", async () => {
    const { licence } = await deploy();
    const sum = (await licence.SALE_SUPPLY())
      + (await licence.RESERVED_SUPPLY())
      + (await licence.GIVEAWAY_SUPPLY());
    expect(sum).to.equal(await licence.MAX_SUPPLY());
    expect(await licence.MAX_SUPPLY()).to.equal(12_500n);
    expect(await licence.GIVEAWAY_SUPPLY()).to.equal(500n);
  });

  it("totalSupply counts all three pools, not two", async () => {
    const { licence, admin, minter, giver, alice, bob } = await deploy();
    await licence.connect(minter).mintSale(alice.address, 3);
    await licence.connect(admin).mintReserved(alice.address, 2);
    await licence.connect(giver).mintGiveaway(bob.address);
    expect(await licence.totalSupply()).to.equal(6);
  });

  // --- pools cannot borrow from each other ---------------------------------

  it("the giveaway minter cannot touch the sale or reserve pools", async () => {
    const { licence, giver, alice } = await deploy();
    await expect(licence.connect(giver).mintSale(alice.address, 1))
      .to.be.revertedWithCustomError(licence, "AccessControlUnauthorizedAccount");
    await expect(licence.connect(giver).mintReserved(alice.address, 1))
      .to.be.revertedWithCustomError(licence, "AccessControlUnauthorizedAccount");
  });

  it("the sale minter cannot mint the giveaway", async () => {
    const { licence, minter, alice } = await deploy();
    await expect(licence.connect(minter).mintGiveaway(alice.address))
      .to.be.revertedWithCustomError(licence, "AccessControlUnauthorizedAccount");
  });

  it("THE ADMIN CANNOT MINT THE GIVEAWAY EITHER — the role is separate, not implied", async () => {
    const { licence, admin, alice } = await deploy();
    await expect(licence.connect(admin).mintGiveaway(alice.address))
      .to.be.revertedWithCustomError(licence, "AccessControlUnauthorizedAccount");
    await expect(licence.connect(admin).mintGiveawayBatch([alice.address]))
      .to.be.revertedWithCustomError(licence, "AccessControlUnauthorizedAccount");
  });

  it("exhausting the giveaway leaves the sale and reserve untouched", async () => {
    const { licence, giver } = await deploy();
    const wallets = [];
    for (let i = 0; i < 500; i++) {
      wallets.push(ethers.getAddress("0x" + (i + 1).toString(16).padStart(40, "0")));
    }
    for (let i = 0; i < 500; i += 100) {
      await licence.connect(giver).mintGiveawayBatch(wallets.slice(i, i + 100));
    }
    expect(await licence.giveawayRemaining()).to.equal(0);
    expect(await licence.saleRemaining()).to.equal(await licence.SALE_SUPPLY());
    expect(await licence.reserveRemaining()).to.equal(await licence.RESERVED_SUPPLY());
  });

  it("cannot mint past GIVEAWAY_SUPPLY", async () => {
    const { licence, giver, alice } = await deploy();
    const wallets = [];
    for (let i = 0; i < 500; i++) {
      wallets.push(ethers.getAddress("0x" + (i + 1).toString(16).padStart(40, "0")));
    }
    for (let i = 0; i < 500; i += 100) {
      await licence.connect(giver).mintGiveawayBatch(wallets.slice(i, i + 100));
    }
    await expect(licence.connect(giver).mintGiveaway(alice.address))
      .to.be.revertedWithCustomError(licence, "GiveawayExhausted");
  });

  // --- one per wallet ------------------------------------------------------

  it("one per wallet — a second claim reverts", async () => {
    const { licence, giver, alice } = await deploy();
    await licence.connect(giver).mintGiveaway(alice.address);
    await expect(licence.connect(giver).mintGiveaway(alice.address))
      .to.be.revertedWithCustomError(licence, "AlreadyClaimed").withArgs(alice.address);
    expect(await licence.giveawayMinted()).to.equal(1);
  });

  it("ONE PER WALLET MEANS ONE EVER — transferring it away does not free a second", async () => {
    const { licence, admin, minter, giver, alice, bob } = await deploy();
    await licence.connect(giver).mintGiveaway(alice.address);
    await sellOut(licence, minter, admin.address);      // unlock transfers
    expect(await licence.transfersOpen()).to.equal(true);

    await licence.connect(alice).transferFrom(alice.address, bob.address, 1);
    expect(await licence.balanceOf(alice.address)).to.equal(0);

    await expect(licence.connect(giver).mintGiveaway(alice.address))
      .to.be.revertedWithCustomError(licence, "AlreadyClaimed");
  });

  it("giveawayClaimed is readable, so a script can filter before sending", async () => {
    const { licence, giver, alice, bob } = await deploy();
    await licence.connect(giver).mintGiveaway(alice.address);
    expect(await licence.giveawayClaimed(alice.address)).to.equal(true);
    expect(await licence.giveawayClaimed(bob.address)).to.equal(false);
  });

  it("refuses the zero address", async () => {
    const { licence, giver } = await deploy();
    await expect(licence.connect(giver).mintGiveaway(ethers.ZeroAddress))
      .to.be.revertedWithCustomError(licence, "ZeroAddress");
  });

  // --- the batch -----------------------------------------------------------

  it("a batch mints exactly one to each wallet", async () => {
    const { licence, giver, alice, bob, carol } = await deploy();
    await licence.connect(giver).mintGiveawayBatch([alice.address, bob.address, carol.address]);
    for (const w of [alice, bob, carol]) expect(await licence.balanceOf(w.address)).to.equal(1);
    expect(await licence.giveawayMinted()).to.equal(3);
  });

  it("A DUPLICATE ANYWHERE REVERTS THE WHOLE BATCH AND MINTS NOTHING", async () => {
    const { licence, giver, alice, bob, carol } = await deploy();
    await licence.connect(giver).mintGiveaway(carol.address);
    const before = await licence.giveawayMinted();

    // carol is third: the first two would already have minted without the revert
    await expect(
      licence.connect(giver).mintGiveawayBatch([alice.address, bob.address, carol.address])
    ).to.be.revertedWithCustomError(licence, "AlreadyClaimed").withArgs(carol.address);

    expect(await licence.giveawayMinted()).to.equal(before);
    expect(await licence.balanceOf(alice.address)).to.equal(0);
    expect(await licence.balanceOf(bob.address)).to.equal(0);
  });

  it("re-running the same airdrop batch fails loudly rather than half-succeeding", async () => {
    const { licence, giver, alice, bob } = await deploy();
    const batch = [alice.address, bob.address];
    await licence.connect(giver).mintGiveawayBatch(batch);
    await expect(licence.connect(giver).mintGiveawayBatch(batch))
      .to.be.revertedWithCustomError(licence, "AlreadyClaimed");
    expect(await licence.giveawayMinted()).to.equal(2);
  });

  it("a batch longer than the remaining pool reverts before minting anything", async () => {
    const { licence, giver } = await deploy();
    const wallets = [];
    for (let i = 0; i < 501; i++) {
      wallets.push(ethers.getAddress("0x" + (i + 1).toString(16).padStart(40, "0")));
    }
    await expect(licence.connect(giver).mintGiveawayBatch(wallets))
      .to.be.revertedWithCustomError(licence, "GiveawayExhausted").withArgs(501, 500);
    expect(await licence.giveawayMinted()).to.equal(0);
  });

  it("an empty batch reverts rather than silently doing nothing", async () => {
    const { licence, giver } = await deploy();
    await expect(licence.connect(giver).mintGiveawayBatch([]))
      .to.be.revertedWithCustomError(licence, "ZeroQuantity");
  });

  it("emits GiveawayClaimed with the real token id", async () => {
    const { licence, minter, giver, alice, bob } = await deploy();
    await licence.connect(minter).mintSale(alice.address, 4);   // ids 1-4
    await expect(licence.connect(giver).mintGiveaway(bob.address))
      .to.emit(licence, "GiveawayClaimed").withArgs(bob.address, 5);
    expect(await licence.ownerOf(5)).to.equal(bob.address);
  });

  // --- the transfer lock ---------------------------------------------------

  it("giveaway licences mint while transfers are locked", async () => {
    const { licence, giver, alice } = await deploy();
    await licence.connect(giver).mintGiveaway(alice.address);
    expect(await licence.balanceOf(alice.address)).to.equal(1);
    expect(await licence.transfersOpen()).to.equal(false);
  });

  it("giveaway licences are locked on the same terms as sold ones", async () => {
    const { licence, giver, alice, bob } = await deploy();
    await licence.connect(giver).mintGiveaway(alice.address);
    await expect(licence.connect(alice).transferFrom(alice.address, bob.address, 1))
      .to.be.revertedWithCustomError(licence, "TransfersLocked");
  });

  it("MINTING THE WHOLE GIVEAWAY DOES NOT OPEN TRANSFERS — only the sale does", async () => {
    const { licence, giver } = await deploy();
    const wallets = [];
    for (let i = 0; i < 500; i++) {
      wallets.push(ethers.getAddress("0x" + (i + 1).toString(16).padStart(40, "0")));
    }
    for (let i = 0; i < 500; i += 100) {
      await licence.connect(giver).mintGiveawayBatch(wallets.slice(i, i + 100));
    }
    expect(await licence.giveawayRemaining()).to.equal(0);
    expect(await licence.transfersOpen()).to.equal(false);
  });

  it("the sale selling out still opens transfers with a giveaway outstanding", async () => {
    const { licence, admin, minter, giver, alice } = await deploy();
    await licence.connect(giver).mintGiveaway(alice.address);
    await sellOut(licence, minter, admin.address);
    expect(await licence.transfersOpen()).to.equal(true);
  });

  // --- ids ----------------------------------------------------------------

  it("token ids never collide across the three pools", async () => {
    const { licence, admin, minter, giver, alice, bob, carol } = await deploy();
    await licence.connect(minter).mintSale(alice.address, 2);      // 1,2
    await licence.connect(giver).mintGiveaway(bob.address);        // 3
    await licence.connect(admin).mintReserved(carol.address, 2);   // 4,5
    await licence.connect(giver).mintGiveaway(carol.address);      // 6
    expect(await licence.ownerOf(2)).to.equal(alice.address);
    expect(await licence.ownerOf(3)).to.equal(bob.address);
    expect(await licence.ownerOf(5)).to.equal(carol.address);
    expect(await licence.ownerOf(6)).to.equal(carol.address);
    expect(await licence.totalSupply()).to.equal(6);
  });
});
