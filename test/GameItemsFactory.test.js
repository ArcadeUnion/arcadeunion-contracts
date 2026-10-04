const { expect } = require("chai");
const { ethers } = require("hardhat");

/**
 * The ERC-1155 game item factory.
 *
 * The interesting surface is the cap: optional, one-way, and checked against
 * CURRENT supply so burns free the slot back up. Get that wrong and you either
 * strand holders or quietly inflate a scarce item.
 */
describe("GameItemsFactory", function () {
  const BASIC = 1n, TURBO = 2n, HELMET = 3n, LEGENDARY = 4n;

  async function deploy() {
    const [deployer, dev, player, other] = await ethers.getSigners();
    const F = await ethers.getContractFactory("GameItemsFactory");
    const factory = await F.deploy();
    const r = await (await factory.connect(dev).createCollection(
      "Pixel Racers Items", "https://pixelracers.example/item/{id}.json",
      dev.address, "Pixel Racers")).wait();
    const ev = r.logs.map((l) => { try { return factory.interface.parseLog(l); } catch { return null; } })
                     .find((e) => e && e.name === "GameItemsCreated");
    const items = await ethers.getContractAt("GameItems1155", ev.args.collection);
    return { factory, items, addr: ev.args.collection, deployer, dev, player, other };
  }

  it("deploys a collection with a name, uri and owner", async () => {
    const { items, dev } = await deploy();
    expect(await items.name()).to.equal("Pixel Racers Items");
    expect(await items.gameName()).to.equal("Pixel Racers");
    expect(await items.owner()).to.equal(dev.address);
    expect(await items.uri(BASIC)).to.equal("https://pixelracers.example/item/{id}.json");
  });

  it("mints stackable items and tracks supply per id", async () => {
    const { items, dev, player } = await deploy();
    await items.connect(dev).mint(player.address, BASIC, 400n);
    await items.connect(dev).mint(player.address, TURBO, 3n);
    expect(await items.balanceOf(player.address, BASIC)).to.equal(400n);
    expect(await items["totalSupply(uint256)"](BASIC)).to.equal(400n);
    expect(await items["totalSupply(uint256)"](TURBO)).to.equal(3n);
    expect(await items.exists(HELMET)).to.equal(false);
  });

  it("mints a whole inventory in one transaction", async () => {
    const { items, dev, player } = await deploy();
    await items.connect(dev).mintBatch(player.address,
      [BASIC, TURBO, HELMET], [400n, 2n, 1n]);
    const bals = await items.balanceOfBatch(
      [player.address, player.address, player.address], [BASIC, TURBO, HELMET]);
    expect(bals.map(String)).to.deep.equal(["400", "2", "1"]);
  });

  it("items are UNCAPPED by default — you want unlimited wood", async () => {
    const { items, dev, player } = await deploy();
    expect(await items.itemCap(BASIC)).to.equal(0n);
    await items.connect(dev).mint(player.address, BASIC, 10n ** 6n);
    expect(await items["totalSupply(uint256)"](BASIC)).to.equal(10n ** 6n);
  });

  it("a cap is enforced, single and batch", async () => {
    const { items, dev, player } = await deploy();
    await items.connect(dev).setItemCap(LEGENDARY, 10n);
    await items.connect(dev).mint(player.address, LEGENDARY, 10n);
    await expect(items.connect(dev).mint(player.address, LEGENDARY, 1n))
      .to.be.revertedWithCustomError(items, "CapExceeded").withArgs(LEGENDARY, 1n, 0n);
    await expect(items.connect(dev).mintBatch(player.address, [BASIC, LEGENDARY], [1n, 1n]))
      .to.be.revertedWithCustomError(items, "CapExceeded");
  });

  it("A CAP IS ONE-WAY — it cannot be raised, lowered or replaced", async () => {
    const { items, dev } = await deploy();
    await items.connect(dev).setItemCap(LEGENDARY, 10n);
    await expect(items.connect(dev).setItemCap(LEGENDARY, 1000n))
      .to.be.revertedWithCustomError(items, "CapAlreadySet").withArgs(LEGENDARY, 10n);
    await expect(items.connect(dev).setItemCap(LEGENDARY, 5n))
      .to.be.revertedWithCustomError(items, "CapAlreadySet");
    expect(await items.itemCap(LEGENDARY)).to.equal(10n);
  });

  it("a cap cannot be set below what already exists — no stranded holders", async () => {
    const { items, dev, player } = await deploy();
    await items.connect(dev).mint(player.address, HELMET, 50n);
    await expect(items.connect(dev).setItemCap(HELMET, 10n))
      .to.be.revertedWithCustomError(items, "CapBelowSupply").withArgs(HELMET, 10n, 50n);
    await items.connect(dev).setItemCap(HELMET, 50n);   // exactly current is fine
    expect(await items.itemCap(HELMET)).to.equal(50n);
  });

  it("burning frees the cap slot — a capped CONSUMABLE still works", async () => {
    const { items, dev, player } = await deploy();
    await items.connect(dev).setItemCap(TURBO, 5n);
    await items.connect(dev).mint(player.address, TURBO, 5n);
    await expect(items.connect(dev).mint(player.address, TURBO, 1n))
      .to.be.revertedWithCustomError(items, "CapExceeded");
    await items.connect(player).burn(player.address, TURBO, 2n);   // player uses two
    await items.connect(dev).mint(player.address, TURBO, 2n);       // and can earn two more
    expect(await items["totalSupply(uint256)"](TURBO)).to.equal(5n);
  });

  it("only the owner mints; the owner cannot take or burn a player's items", async () => {
    const { items, dev, player, other } = await deploy();
    await items.connect(dev).mint(player.address, BASIC, 10n);
    await expect(items.connect(other).mint(other.address, BASIC, 1n))
      .to.be.revertedWithCustomError(items, "OwnableUnauthorizedAccount");
    await expect(items.connect(dev).burn(player.address, BASIC, 1n)).to.be.reverted;
    await expect(items.connect(dev).safeTransferFrom(player.address, other.address, BASIC, 1n, "0x"))
      .to.be.reverted;
    expect(await items.balanceOf(player.address, BASIC)).to.equal(10n);
  });

  it("metadata can be repointed then frozen, one way", async () => {
    const { items, dev } = await deploy();
    await items.connect(dev).setURI("https://new.example/{id}.json");
    expect(await items.uri(BASIC)).to.equal("https://new.example/{id}.json");
    await items.connect(dev).freezeMetadata();
    await expect(items.connect(dev).setURI("https://rug.example/{id}.json"))
      .to.be.revertedWithCustomError(items, "MetadataIsFrozen");
    const fns = items.interface.fragments.filter((f) => f.type === "function").map((f) => f.name);
    expect(fns).to.not.include("unfreezeMetadata");
  });

  it("rejects mismatched batch arrays and zero amounts", async () => {
    const { items, dev, player } = await deploy();
    await expect(items.connect(dev).mintBatch(player.address, [BASIC, TURBO], [1n]))
      .to.be.revertedWithCustomError(items, "LengthMismatch");
    await expect(items.connect(dev).mintBatch(player.address, [BASIC], [0n]))
      .to.be.revertedWithCustomError(items, "ZeroAmount");
    await expect(items.connect(dev).mint(player.address, BASIC, 0n))
      .to.be.revertedWithCustomError(items, "ZeroAmount");
  });

  it("records provenance, not endorsement, and pages safely", async () => {
    const { factory, addr, dev } = await deploy();
    expect(await factory.isFactoryCollection(addr)).to.equal(true);
    const rogue = await (await ethers.getContractFactory("GameItems1155"))
      .deploy("R", "u", dev.address, "Not Ours");
    expect(await factory.isFactoryCollection(await rogue.getAddress())).to.equal(false);
    expect(await factory.collectionCount()).to.equal(1);
    expect((await factory.collectionsPaged(99, 10)).length).to.equal(0);
  });
});
