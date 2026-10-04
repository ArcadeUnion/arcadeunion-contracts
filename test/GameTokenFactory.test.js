const { expect } = require("chai");
const { ethers } = require("hardhat");

/**
 * The game token factory.
 *
 * The tests that matter are not "does it deploy a token" but the promises the
 * contracts make by what they DON'T have: no mint, no owner, no fee, no freeze,
 * no upgrade path. Those are only real if something checks that the functions
 * are genuinely absent — a comment saying "no mint function" is worth nothing.
 */
describe("GameTokenFactory", function () {
  async function deploy() {
    const [deployer, dev, player, other] = await ethers.getSigners();
    const F = await ethers.getContractFactory("GameTokenFactory");
    const factory = await F.deploy();
    return { factory, deployer, dev, player, other };
  }

  const make = async (factory, signer, over = {}) => {
    const a = { name: "Pixel Racers Fuel", symbol: "RACE", supply: 100_000_000n,
                owner: signer.address, game: "Pixel Racers", ...over };
    const tx = await factory.connect(signer).createToken(a.name, a.symbol, a.supply, a.owner, a.game);
    const r = await tx.wait();
    const ev = r.logs.map((l) => { try { return factory.interface.parseLog(l); } catch { return null; } })
                     .find((e) => e && e.name === "GameTokenCreated");
    return { addr: ev.args.token, ev, args: a };
  };

  // --- it does the job -----------------------------------------------------

  it("deploys a token with the whole supply to the nominated owner", async () => {
    const { factory, dev } = await deploy();
    const { addr } = await make(factory, dev);
    const t = await ethers.getContractAt("GameToken", addr);

    expect(await t.name()).to.equal("Pixel Racers Fuel");
    expect(await t.symbol()).to.equal("RACE");
    expect(await t.gameName()).to.equal("Pixel Racers");
    expect(await t.decimals()).to.equal(18);
    expect(await t.totalSupply()).to.equal(ethers.parseEther("100000000"));
    expect(await t.balanceOf(dev.address)).to.equal(ethers.parseEther("100000000"));
  });

  it("SUPPLY IS IN WHOLE TOKENS, not wei — the argument people get wrong", async () => {
    const { factory, dev } = await deploy();
    const { addr } = await make(factory, dev, { supply: 1n });
    const t = await ethers.getContractAt("GameToken", addr);
    expect(await t.totalSupply()).to.equal(ethers.parseEther("1"));
  });

  it("the supply can go to someone other than the creator", async () => {
    const { factory, dev, player } = await deploy();
    const { addr } = await make(factory, dev, { owner: player.address });
    const t = await ethers.getContractAt("GameToken", addr);
    expect(await t.balanceOf(player.address)).to.equal(ethers.parseEther("100000000"));
    expect(await t.balanceOf(dev.address)).to.equal(0);
  });

  // --- the promises, tested as absences ------------------------------------

  it("THE TOKEN HAS NO MINT FUNCTION — supply is fixed forever", async () => {
    const { factory, dev } = await deploy();
    const { addr } = await make(factory, dev);
    const t = await ethers.getContractAt("GameToken", addr);
    const fns = t.interface.fragments.filter((f) => f.type === "function").map((f) => f.name);
    expect(fns).to.not.include("mint");
    for (const banned of ["mint", "owner", "transferOwnership", "pause", "unpause",
                          "blacklist", "setFee", "upgradeTo", "renounceOwnership"]) {
      expect(fns, `${banned}() must not exist`).to.not.include(banned);
    }
  });

  it("nobody can inflate the supply — not the creator, not the factory", async () => {
    const { factory, dev } = await deploy();
    const { addr } = await make(factory, dev);
    const t = await ethers.getContractAt("GameToken", addr);
    const before = await t.totalSupply();
    // There is no selector to call. Prove it by trying a raw call to mint(address,uint256).
    const sel = ethers.id("mint(address,uint256)").slice(0, 10);
    const data = sel + ethers.AbiCoder.defaultAbiCoder()
      .encode(["address", "uint256"], [dev.address, 1n]).slice(2);
    await expect(dev.sendTransaction({ to: addr, data })).to.be.reverted;
    expect(await t.totalSupply()).to.equal(before);
  });

  it("transfers move the exact amount — no fee, no tax", async () => {
    const { factory, dev, player } = await deploy();
    const { addr } = await make(factory, dev);
    const t = await ethers.getContractAt("GameToken", addr);
    const amount = ethers.parseEther("1234.5678");
    await t.connect(dev).transfer(player.address, amount);
    expect(await t.balanceOf(player.address)).to.equal(amount);
  });

  it("a holder can burn their own tokens, and it really reduces supply", async () => {
    const { factory, dev } = await deploy();
    const { addr } = await make(factory, dev);
    const t = await ethers.getContractAt("GameToken", addr);
    const before = await t.totalSupply();
    await t.connect(dev).burn(ethers.parseEther("1000"));
    expect(await t.totalSupply()).to.equal(before - ethers.parseEther("1000"));
  });

  it("burning is a HOLDER power, not an admin one — nobody can burn your balance", async () => {
    const { factory, dev, player, other } = await deploy();
    const { addr } = await make(factory, dev, { owner: player.address });
    const t = await ethers.getContractAt("GameToken", addr);
    await expect(t.connect(other).burnFrom(player.address, 1n)).to.be.reverted;
    await expect(t.connect(dev).burnFrom(player.address, 1n)).to.be.reverted;
    expect(await t.balanceOf(player.address)).to.equal(ethers.parseEther("100000000"));
  });

  // --- the registry --------------------------------------------------------

  it("records provenance — and isFactoryToken is NOT an endorsement", async () => {
    const { factory, dev } = await deploy();
    const { addr } = await make(factory, dev);
    expect(await factory.isFactoryToken(addr)).to.equal(true);

    // A token deployed directly, bypassing the factory, must not be claimed.
    const rogue = await (await ethers.getContractFactory("GameToken"))
      .deploy("Rogue", "ROG", 1n, dev.address, "Not Ours");
    expect(await factory.isFactoryToken(await rogue.getAddress())).to.equal(false);
  });

  it("tracks tokens per creator", async () => {
    const { factory, dev, other } = await deploy();
    await make(factory, dev, { symbol: "A" });
    await make(factory, dev, { symbol: "B" });
    await make(factory, other, { symbol: "C" });
    expect((await factory.tokensByCreator(dev.address)).length).to.equal(2);
    expect((await factory.tokensByCreator(other.address)).length).to.equal(1);
    expect(await factory.tokenCount()).to.equal(3);
  });

  it("paging past the end returns an empty page rather than reverting", async () => {
    const { factory, dev } = await deploy();
    await make(factory, dev);
    expect((await factory.tokensPaged(0, 10)).length).to.equal(1);
    expect((await factory.tokensPaged(5, 10)).length).to.equal(0);
    expect((await factory.tokensPaged(0, 0)).length).to.equal(0);
  });

  it("emits everything an indexer needs, without reading the token back", async () => {
    const { factory, dev, player } = await deploy();
    const { ev } = await make(factory, dev, { owner: player.address });
    expect(ev.args.creator).to.equal(dev.address);
    expect(ev.args.owner).to.equal(player.address);
    expect(ev.args.name).to.equal("Pixel Racers Fuel");
    expect(ev.args.symbol).to.equal("RACE");
    expect(ev.args.totalSupply).to.equal(100_000_000n);
    expect(ev.args.gameName).to.equal("Pixel Racers");
  });

  // --- bad input -----------------------------------------------------------

  it("refuses zero supply, zero owner and empty names", async () => {
    const { factory, dev } = await deploy();
    await expect(factory.connect(dev).createToken("A", "A", 0n, dev.address, "g"))
      .to.be.revertedWithCustomError(factory, "ZeroSupply");
    await expect(factory.connect(dev).createToken("A", "A", 1n, ethers.ZeroAddress, "g"))
      .to.be.revertedWithCustomError(factory, "ZeroAddress");
    await expect(factory.connect(dev).createToken("", "A", 1n, dev.address, "g"))
      .to.be.revertedWithCustomError(factory, "EmptyName");
    await expect(factory.connect(dev).createToken("A", "", 1n, dev.address, "g"))
      .to.be.revertedWithCustomError(factory, "EmptyName");
  });

  it("anyone can use it — there is no allowlist", async () => {
    const { factory, other } = await deploy();
    const { addr } = await make(factory, other, { symbol: "ANY" });
    expect(await factory.isFactoryToken(addr)).to.equal(true);
  });
});
