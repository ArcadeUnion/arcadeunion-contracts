const { expect } = require("chai");
const { ethers } = require("hardhat");

/**
 * The NFT collection factory.
 *
 * GameNFT has an owner where GameToken does not, so the tests that matter are
 * about the EDGES of that power: what the owner can do, and the specific things
 * it must never be able to do — raise the cap, touch somebody else's token, or
 * rewrite metadata after promising not to.
 */
describe("GameNFTFactory", function () {
  async function deploy() {
    const [deployer, dev, player, other] = await ethers.getSigners();
    const F = await ethers.getContractFactory("GameNFTFactory");
    const factory = await F.deploy();
    return { factory, deployer, dev, player, other };
  }

  const make = async (factory, signer, over = {}) => {
    const a = { name: "Pixel Racers Drivers", symbol: "DRIVER",
                uri: "https://pixelracers.example/meta/", max: 1000n,
                owner: signer.address, game: "Pixel Racers",
                royalty: [ethers.ZeroAddress, 0n], ...over };
    const r = await (await factory.connect(signer)
      .createCollection(a.name, a.symbol, a.uri, a.max, a.owner, a.game, a.royalty)).wait();
    const ev = r.logs.map((l) => { try { return factory.interface.parseLog(l); } catch { return null; } })
                     .find((e) => e && e.name === "GameNFTCreated");
    return { addr: ev.args.collection, ev, nft: await ethers.getContractAt("GameNFT", ev.args.collection) };
  };

  it("deploys a collection owned by the nominated address", async () => {
    const { factory, dev, player } = await deploy();
    const { nft } = await make(factory, dev, { owner: player.address });
    expect(await nft.name()).to.equal("Pixel Racers Drivers");
    expect(await nft.symbol()).to.equal("DRIVER");
    expect(await nft.gameName()).to.equal("Pixel Racers");
    expect(await nft.maxSupply()).to.equal(1000n);
    expect(await nft.owner()).to.equal(player.address);
    expect(await nft.totalSupply()).to.equal(0);
  });

  it("mints to players, ids from 1, and reports remaining supply", async () => {
    const { factory, dev, player } = await deploy();
    const { nft } = await make(factory, dev, { max: 3n });
    await nft.connect(dev).mint(player.address);
    await nft.connect(dev).mint(player.address);
    expect(await nft.ownerOf(1)).to.equal(player.address);
    expect(await nft.ownerOf(2)).to.equal(player.address);
    expect(await nft.totalSupply()).to.equal(2);
    expect(await nft.remainingSupply()).to.equal(1);
    expect(await nft.tokenURI(1)).to.equal("https://pixelracers.example/meta/1");
  });

  it("THE CAP IS IMMUTABLE — there is no function to raise it", async () => {
    const { factory, dev } = await deploy();
    const { nft } = await make(factory, dev, { max: 2n });
    const fns = nft.interface.fragments.filter((f) => f.type === "function").map((f) => f.name);
    for (const banned of ["setMaxSupply", "increaseMaxSupply", "upgradeTo", "pause"]) {
      expect(fns, `${banned}() must not exist`).to.not.include(banned);
    }
  });

  it("refuses to mint past the cap, single and batch", async () => {
    const { factory, dev, player } = await deploy();
    const { nft } = await make(factory, dev, { max: 2n });
    await nft.connect(dev).mintBatch(player.address, 2);
    await expect(nft.connect(dev).mint(player.address))
      .to.be.revertedWithCustomError(nft, "SupplyExhausted");
    const { nft: n2 } = await make(factory, dev, { max: 2n, symbol: "D2" });
    await expect(n2.connect(dev).mintBatch(player.address, 3))
      .to.be.revertedWithCustomError(n2, "SupplyExhausted").withArgs(3, 2);
  });

  it("only the owner can mint", async () => {
    const { factory, dev, other, player } = await deploy();
    const { nft } = await make(factory, dev);
    await expect(nft.connect(other).mint(player.address))
      .to.be.revertedWithCustomError(nft, "OwnableUnauthorizedAccount");
  });

  it("THE OWNER CANNOT TOUCH A PLAYER'S TOKEN — no seizure, no burn", async () => {
    const { factory, dev, player, other } = await deploy();
    const { nft } = await make(factory, dev);
    await nft.connect(dev).mint(player.address);
    await expect(nft.connect(dev).transferFrom(player.address, other.address, 1)).to.be.reverted;
    const fns = nft.interface.fragments.filter((f) => f.type === "function").map((f) => f.name);
    expect(fns).to.not.include("burn");
    expect(await nft.ownerOf(1)).to.equal(player.address);
  });

  it("metadata can be repointed, then frozen — and freezing is one way", async () => {
    const { factory, dev, player } = await deploy();
    const { nft } = await make(factory, dev);
    await nft.connect(dev).mint(player.address);
    await nft.connect(dev).setBaseURI("https://new.example/");
    expect(await nft.tokenURI(1)).to.equal("https://new.example/1");

    await nft.connect(dev).freezeMetadata();
    expect(await nft.metadataFrozen()).to.equal(true);
    await expect(nft.connect(dev).setBaseURI("https://rug.example/"))
      .to.be.revertedWithCustomError(nft, "MetadataIsFrozen");

    const fns = nft.interface.fragments.filter((f) => f.type === "function").map((f) => f.name);
    expect(fns, "there must be no unfreeze").to.not.include("unfreezeMetadata");
    expect(await nft.tokenURI(1)).to.equal("https://new.example/1");
  });

  it("records provenance, not endorsement", async () => {
    const { factory, dev } = await deploy();
    const { addr } = await make(factory, dev);
    expect(await factory.isFactoryCollection(addr)).to.equal(true);
    const rogue = await (await ethers.getContractFactory("GameNFT"))
      .deploy("R", "R", "u", 1n, dev.address, "Not Ours", [ethers.ZeroAddress, 0n]);
    expect(await factory.isFactoryCollection(await rogue.getAddress())).to.equal(false);
  });

  describe("royalties", () => {
    const ROY = (to, bps) => ({ royalty: [to, bps] });

    it("sets an ERC-2981 royalty the marketplace can read", async () => {
      const { factory, dev, player } = await deploy();
      const { nft } = await make(factory, dev, ROY(player.address, 500n));
      expect(await nft.supportsInterface("0x2a55205a")).to.equal(true);   // IERC2981
      const [who, amount] = await nft.royaltyInfo(1n, ethers.parseEther("100"));
      expect(who).to.equal(player.address);
      expect(amount).to.equal(ethers.parseEther("5"));
    });

    it("defaults to no royalty, and no royalty means no receiver", async () => {
      const { factory, dev } = await deploy();
      const { nft } = await make(factory, dev);
      const [who, amount] = await nft.royaltyInfo(1n, ethers.parseEther("100"));
      expect(who).to.equal(ethers.ZeroAddress);
      expect(amount).to.equal(0n);
      expect(await nft.maxRoyaltyBps()).to.equal(0n);
    });

    it("refuses a royalty over 10% at creation", async () => {
      const { factory, dev } = await deploy();
      await expect(factory.connect(dev).createCollection(
        "A", "A", "u", 1n, dev.address, "g", [dev.address, 1001n]
      )).to.be.revertedWithCustomError(
        await ethers.getContractFactory("GameNFT"), "RoyaltyTooHigh");
    });

    it("refuses a rate with no receiver behind it", async () => {
      const { factory, dev } = await deploy();
      await expect(factory.connect(dev).createCollection(
        "A", "A", "u", 1n, dev.address, "g", [ethers.ZeroAddress, 500n]
      )).to.be.revertedWithCustomError(
        await ethers.getContractFactory("GameNFT"), "ZeroAddress");
    });

    it("THE RATE CAN BE LOWERED BUT NEVER RAISED — the ceiling is the birth rate", async () => {
      const { factory, dev, player, other } = await deploy();
      const { nft } = await make(factory, dev, ROY(player.address, 500n));

      await expect(nft.connect(dev).setRoyalty(other.address, 200n)).to.emit(nft, "RoyaltySet");
      expect((await nft.royaltyInfo(1n, 10_000n))[1]).to.equal(200n);

      // Back up to the ceiling is allowed; past it is not.
      await nft.connect(dev).setRoyalty(other.address, 500n);
      await expect(nft.connect(dev).setRoyalty(other.address, 501n))
        .to.be.revertedWithCustomError(nft, "RoyaltyTooHigh");
    });

    it("a collection born with no royalty can never grow one", async () => {
      const { factory, dev, player } = await deploy();
      const { nft } = await make(factory, dev);
      await expect(nft.connect(dev).setRoyalty(player.address, 1n))
        .to.be.revertedWithCustomError(nft, "RoyaltyTooHigh");
    });

    it("lets the owner drop the royalty to nothing", async () => {
      const { factory, dev, player } = await deploy();
      const { nft } = await make(factory, dev, ROY(player.address, 500n));
      await nft.connect(dev).setRoyalty(ethers.ZeroAddress, 0n);
      const [who, amount] = await nft.royaltyInfo(1n, 10_000n);
      expect(who).to.equal(ethers.ZeroAddress);
      expect(amount).to.equal(0n);
    });

    it("only the owner can change it", async () => {
      const { factory, dev, player, other } = await deploy();
      const { nft } = await make(factory, dev, ROY(player.address, 500n));
      await expect(nft.connect(other).setRoyalty(other.address, 100n))
        .to.be.revertedWithCustomError(nft, "OwnableUnauthorizedAccount");
    });

    it("FREEZING IS ONE WAY — there is no unfreeze", async () => {
      const { factory, dev, player } = await deploy();
      const { nft } = await make(factory, dev, ROY(player.address, 500n));
      await expect(nft.connect(dev).freezeRoyalty()).to.emit(nft, "RoyaltyFrozen");
      await expect(nft.connect(dev).setRoyalty(player.address, 100n))
        .to.be.revertedWithCustomError(nft, "RoyaltyIsFrozen");
      expect(nft.interface.fragments.some((f) => /unfreeze|thaw/i.test(f.name || ""))).to.equal(false);
    });

    it("announces the royalty on creation so an indexer never has to ask", async () => {
      const { factory, dev, player } = await deploy();
      const r = await (await factory.connect(dev).createCollection(
        "A", "A", "u", 10n, dev.address, "g", [player.address, 250n])).wait();
      const ev = r.logs.map((l) => { try { return factory.interface.parseLog(l); } catch { return null; } })
                       .find((e) => e && e.name === "GameNFTRoyalty");
      expect(ev.args.receiver).to.equal(player.address);
      expect(ev.args.bps).to.equal(250n);
    });
  });

  it("tracks per creator and pages safely", async () => {
    const { factory, dev, other } = await deploy();
    await make(factory, dev); await make(factory, dev, { symbol: "B" });
    await make(factory, other, { symbol: "C" });
    expect((await factory.collectionsByCreator(dev.address)).length).to.equal(2);
    expect(await factory.collectionCount()).to.equal(3);
    expect((await factory.collectionsPaged(99, 10)).length).to.equal(0);
  });

  it("refuses zero cap, zero owner and empty names", async () => {
    const { factory, dev } = await deploy();
    await expect(factory.connect(dev).createCollection("A","A","u",0n,dev.address,"g",[ethers.ZeroAddress,0n]))
      .to.be.revertedWithCustomError(factory, "ZeroSupply");
    await expect(factory.connect(dev).createCollection("A","A","u",1n,ethers.ZeroAddress,"g",[ethers.ZeroAddress,0n]))
      .to.be.revertedWithCustomError(factory, "ZeroAddress");
    await expect(factory.connect(dev).createCollection("","A","u",1n,dev.address,"g",[ethers.ZeroAddress,0n]))
      .to.be.revertedWithCustomError(factory, "EmptyName");
  });
});
