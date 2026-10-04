const { expect } = require("chai");
const { ethers } = require("hardhat");

/**
 * The Arcade Registry.
 *
 * Almost every test here is about the SEPARATION OF POWERS, because that is the
 * only thing this contract really is. A registry where the operator can edit or
 * delete an entry is a permission system wearing a directory's clothes, and the
 * way to prove it isn't one is to try the abuses and watch them fail.
 */
describe("ArcadeRegistry", function () {
  const Status = { Active: 0, Paused: 1, Retired: 2 };
  const Verif  = { None: 0, Verified: 1, Flagged: 2 };

  async function deploy() {
    const [admin, dev, otherDev, attacker] = await ethers.getSigners();
    const R = await ethers.getContractFactory("ArcadeRegistry");
    const reg = await R.deploy(admin.address);
    return { reg, admin, dev, otherDev, attacker };
  }

  const register = async (reg, signer, over = {}) => {
    const a = { name: "Pixel Racers", site: "https://pixelracers.example",
                meta: "ipfs://meta", token: ethers.ZeroAddress, ...over };
    await (await reg.connect(signer).registerGame(a.name, a.site, a.meta, a.token)).wait();
    return await reg.gameCount();
  };

  // --- anyone can register -------------------------------------------------

  it("registration is permissionless — no approval, no fee, no allowlist", async () => {
    const { reg, attacker } = await deploy();
    const id = await register(reg, attacker, { name: "Some Random Game" });
    const g = await reg.game(id);
    expect(g.developer).to.equal(attacker.address);
    expect(g.gameName).to.equal("Some Random Game");
    expect(g.status).to.equal(Status.Active);
    expect(g.verification).to.equal(Verif.None);
  });

  it("a game with no token is valid — 'we use ARCU directly'", async () => {
    const { reg, dev } = await deploy();
    const id = await register(reg, dev, { token: ethers.ZeroAddress });
    expect((await reg.game(id)).tokenAddress).to.equal(ethers.ZeroAddress);
  });

  // --- the developer's column ---------------------------------------------

  it("the developer can edit their own entry", async () => {
    const { reg, dev } = await deploy();
    const id = await register(reg, dev);
    await reg.connect(dev).updateGame(id, "Pixel Racers 2", "https://pr2.example", "ipfs://v2", ethers.ZeroAddress);
    const g = await reg.game(id);
    expect(g.gameName).to.equal("Pixel Racers 2");
    expect(g.website).to.equal("https://pr2.example");
  });

  it("nobody else can edit it — not another dev, not an attacker", async () => {
    const { reg, dev, otherDev, attacker } = await deploy();
    const id = await register(reg, dev);
    for (const who of [otherDev, attacker]) {
      await expect(reg.connect(who).updateGame(id, "Hijacked", "", "", ethers.ZeroAddress))
        .to.be.revertedWithCustomError(reg, "NotTheDeveloper");
      await expect(reg.connect(who).setStatus(id, Status.Retired))
        .to.be.revertedWithCustomError(reg, "NotTheDeveloper");
    }
    expect((await reg.game(id)).gameName).to.equal("Pixel Racers");
  });

  it("links NFT and item contracts, and refuses duplicates", async () => {
    const { reg, dev } = await deploy();
    const id = await register(reg, dev);
    const a = ethers.Wallet.createRandom().address, b = ethers.Wallet.createRandom().address;
    await reg.connect(dev).linkNftContract(id, a);
    await reg.connect(dev).linkItemContract(id, b);
    expect(await reg.nftContracts(id)).to.deep.equal([a]);
    expect(await reg.itemContracts(id)).to.deep.equal([b]);
    await expect(reg.connect(dev).linkNftContract(id, a))
      .to.be.revertedWithCustomError(reg, "AlreadyLinked");
  });

  it("LINKING DOES NOT REQUIRE A FACTORY CONTRACT — a hand-written ERC-721 is fine", async () => {
    const { reg, dev } = await deploy();
    const id = await register(reg, dev);
    // Deployed directly, never touched a factory.
    const rogue = await (await ethers.getContractFactory("GameNFT"))
      .deploy("Mine", "MINE", "u", 10n, dev.address, "Pixel Racers", [ethers.ZeroAddress, 0n]);
    await reg.connect(dev).linkNftContract(id, await rogue.getAddress());
    expect((await reg.nftContracts(id))[0]).to.equal(await rogue.getAddress());
  });

  it("the developer can hand the entry over", async () => {
    const { reg, dev, otherDev } = await deploy();
    const id = await register(reg, dev);
    await reg.connect(dev).transferGameOwnership(id, otherDev.address);
    expect((await reg.game(id)).developer).to.equal(otherDev.address);
    await reg.connect(otherDev).updateGame(id, "Now Mine", "", "", ethers.ZeroAddress);
    await expect(reg.connect(dev).updateGame(id, "Back", "", "", ethers.ZeroAddress))
      .to.be.revertedWithCustomError(reg, "NotTheDeveloper");
  });

  // --- Arcade Union's column, and its limits -------------------------------

  it("a verifier can vouch, withdraw the vouch, and warn — with a reason", async () => {
    const { reg, admin, dev } = await deploy();
    const id = await register(reg, dev);

    await reg.connect(admin).setVerification(id, Verif.Verified, "team KYC'd, contracts reviewed");
    let g = await reg.game(id);
    expect(g.verification).to.equal(Verif.Verified);
    expect(g.verificationNote).to.equal("team KYC'd, contracts reviewed");

    await reg.connect(admin).setVerification(id, Verif.None, "review expired");
    expect((await reg.game(id)).verification).to.equal(Verif.None);

    await reg.connect(admin).setVerification(id, Verif.Flagged, "reported by players");
    g = await reg.game(id);
    expect(g.verification).to.equal(Verif.Flagged);
    expect(g.verificationNote).to.equal("reported by players");
  });

  it("THE ADMIN CANNOT EDIT A GAME — the functions do not exist", async () => {
    const { reg, admin, dev } = await deploy();
    const id = await register(reg, dev);
    await expect(reg.connect(admin).updateGame(id, "Censored", "", "", ethers.ZeroAddress))
      .to.be.revertedWithCustomError(reg, "NotTheDeveloper");
    await expect(reg.connect(admin).setStatus(id, Status.Retired))
      .to.be.revertedWithCustomError(reg, "NotTheDeveloper");
    await expect(reg.connect(admin).linkNftContract(id, dev.address))
      .to.be.revertedWithCustomError(reg, "NotTheDeveloper");
  });

  it("THERE IS NO DELETE — Arcade Union cannot remove a game from the chain", async () => {
    const { reg } = await deploy();
    const fns = reg.interface.fragments.filter((f) => f.type === "function").map((f) => f.name);
    for (const banned of ["deleteGame", "removeGame", "delistGame", "setDeveloper",
                          "setGameName", "adminUpdateGame", "setStatusFor"]) {
      expect(fns, `${banned}() must not exist`).to.not.include(banned);
    }
  });

  it("a flagged game is still fully editable by its developer", async () => {
    // Flagging is an opinion, not a freeze. If it silently disabled the entry it
    // would be a ban with better manners.
    const { reg, admin, dev } = await deploy();
    const id = await register(reg, dev);
    await reg.connect(admin).setVerification(id, Verif.Flagged, "under review");
    await reg.connect(dev).updateGame(id, "Pixel Racers (fixed)", "https://x.example", "ipfs://v2", ethers.ZeroAddress);
    expect((await reg.game(id)).gameName).to.equal("Pixel Racers (fixed)");
    expect((await reg.game(id)).verification).to.equal(Verif.Flagged);
  });

  it("the developer cannot verify their own game", async () => {
    const { reg, dev } = await deploy();
    const id = await register(reg, dev);
    await expect(reg.connect(dev).setVerification(id, Verif.Verified, "trust me"))
      .to.be.revertedWithCustomError(reg, "AccessControlUnauthorizedAccount");
  });

  it("verification survives a developer handover — it is not the dev's to carry", async () => {
    const { reg, admin, dev, otherDev } = await deploy();
    const id = await register(reg, dev);
    await reg.connect(admin).setVerification(id, Verif.Verified, "ok");
    await reg.connect(dev).transferGameOwnership(id, otherDev.address);
    expect((await reg.game(id)).verification).to.equal(Verif.Verified);
    // ...which is exactly why a verifier must be able to withdraw it.
    await reg.connect(admin).setVerification(id, Verif.None, "ownership changed, re-review needed");
    expect((await reg.game(id)).verification).to.equal(Verif.None);
  });

  // --- bookkeeping ---------------------------------------------------------

  it("tracks games per developer and pages safely", async () => {
    const { reg, dev, otherDev } = await deploy();
    await register(reg, dev); await register(reg, dev, { name: "B" });
    await register(reg, otherDev, { name: "C" });
    expect((await reg.gamesByDeveloper(dev.address)).map(Number)).to.deep.equal([1, 2]);
    expect(await reg.gameCount()).to.equal(3);
    expect((await reg.gamesPaged(0, 10)).map(Number)).to.deep.equal([1, 2, 3]);
    expect((await reg.gamesPaged(99, 10)).length).to.equal(0);
  });

  it("rejects empty names and unknown game ids", async () => {
    const { reg, dev, admin } = await deploy();
    await expect(reg.connect(dev).registerGame("", "", "", ethers.ZeroAddress))
      .to.be.revertedWithCustomError(reg, "EmptyName");
    await expect(reg.game(99)).to.be.revertedWithCustomError(reg, "NoSuchGame");
    await expect(reg.connect(admin).setVerification(99, Verif.Verified, "x"))
      .to.be.revertedWithCustomError(reg, "NoSuchGame");
  });
});
