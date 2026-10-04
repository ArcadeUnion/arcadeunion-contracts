const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const nodeCrypto = require("node:crypto");
const { curves, rankEntries, buildResults } = require("../engine/leaderboard");

const ARCU = (n) => ethers.parseEther(n.toString());
const HOUR = 3600;
const KIND = { WEAPON: 0, LAND: 1, BLUEPRINT: 2, MEMORY: 3 };

async function setup({ burnBps = 200, platformBps = 100, royaltyBps = 300 } = {}) {
  const [deployer, admin, platform, studio, alice, bob, carol] = await ethers.getSigners();

  const Token = await ethers.getContractFactory("ArcadeUnionToken");
  const token = await Token.deploy(alice.address, admin.address);   // alice holds the pre-mint

  const Pool = await ethers.getContractFactory("LeaderboardPrizePool");
  const pool = await Pool.deploy(admin.address);

  const Items = await ethers.getContractFactory("GameItems");
  const items = await Items.deploy("The Unfinish'd", "UNFD", "ipfs://meta/",
                                   admin.address, await pool.getAddress());
  await items.connect(admin).grantRole(await items.FORGER_ROLE(), studio.address);
  await items.connect(admin).setRoyalty(studio.address, royaltyBps);

  const Market = await ethers.getContractFactory("ArcadeUnionMarketplace");
  const market = await Market.deploy(admin.address, platform.address, burnBps, platformBps);
  await market.connect(admin).setDefaultPayToken(await token.getAddress());
  await market.connect(admin).setCollectionAllowed(await items.getAddress(), true);

  // spread some ARCU around
  for (const who of [bob, carol]) await token.connect(alice).transfer(who.address, ARCU(1_000_000));

  return { token, pool, items, market, deployer, admin, platform, studio, alice, bob, carol };
}

async function forgeTo(f, who, kind = KIND.WEAPON) {
  const tx = await f.items.connect(f.studio).forge(who.address, kind, ethers.id("recipe"));
  const rc = await tx.wait();
  const ev = rc.logs.map(l => { try { return f.items.interface.parseLog(l); } catch { return null; } })
                    .find(e => e && e.name === "Forged");
  return ev.args.tokenId;
}

async function listAndApprove(f, seller, tokenId, price) {
  await f.items.connect(seller).setApprovalForAll(await f.market.getAddress(), true);
  const tx = await f.market.connect(seller).list(await f.items.getAddress(), tokenId, price);
  const rc = await tx.wait();
  const ev = rc.logs.map(l => { try { return f.market.interface.parseLog(l); } catch { return null; } })
                    .find(e => e && e.name === "Listed");
  return ev.args.id;
}

describe("GameItems", () => {
  it("records who forged an item, and a sale never changes it", async () => {
    const f = await setup();
    const id = await forgeTo(f, f.alice);
    expect((await f.items.itemOf(id)).forgedBy).to.equal(f.alice.address);

    await f.items.connect(f.alice).transferFrom(f.alice.address, f.bob.address, id);
    expect(await f.items.ownerOf(id)).to.equal(f.bob.address);
    expect((await f.items.itemOf(id)).forgedBy).to.equal(f.alice.address);
  });

  it("provenance is advisory, and only bites when a competition asks it to", async () => {
    const f = await setup();
    const id = await forgeTo(f, f.alice, KIND.WEAPON);
    await f.items.connect(f.alice).transferFrom(f.alice.address, f.bob.address, id);

    // Most competitions do not care who forged it.
    expect(await f.items.eligibleFor(id, f.bob.address, false)).to.equal(true);
    // A prize season that does care.
    expect(await f.items.eligibleFor(id, f.bob.address, true)).to.equal(false);
    expect(await f.items.eligibleFor(id, f.alice.address, true)).to.equal(true);
  });

  it("land and blueprints are never gated, whoever holds them", async () => {
    const f = await setup();
    for (const kind of [KIND.LAND, KIND.BLUEPRINT]) {
      const id = await forgeTo(f, f.alice, kind);
      await f.items.connect(f.alice).transferFrom(f.alice.address, f.bob.address, id);
      expect(await f.items.eligibleFor(id, f.bob.address, true)).to.equal(true);
      expect(await f.items.isPowerItem(id)).to.equal(false);
    }
  });

  it("the game cannot mint a memory — a memory is proved, not granted", async () => {
    const f = await setup();
    await expect(f.items.connect(f.studio).forge(f.alice.address, KIND.MEMORY, ethers.id("x")))
      .to.be.revertedWithCustomError(f.items, "MemoriesAreClaimedNotForged");
  });

  it("only the game can forge", async () => {
    const f = await setup();
    await expect(f.items.connect(f.alice).forge(f.alice.address, KIND.WEAPON, ethers.id("x")))
      .to.be.reverted;
  });
});

describe("memories", () => {
  async function settledBoard(f, winners) {
    const boardId = ethers.id("season-memory");
    const chainNow = Number(await time.latest());
    const shareBps = curves.podium();
    await f.pool.connect(f.admin).grantRole(await f.pool.OPERATOR_ROLE(), f.admin.address);
    await f.pool.connect(f.admin).createBoard(
      boardId, await f.token.getAddress(), f.alice.address,
      chainNow - HOUR, chainNow + HOUR, 24 * HOUR, true, shareBps);
    await f.token.connect(f.alice).approve(await f.pool.getAddress(), ARCU(3_000));
    await f.pool.connect(f.alice).fund(boardId, ARCU(3_000));

    const ranked = rankEntries(winners, { places: shareBps.length });
    const { root, proofs } = buildResults(boardId, ranked);
    await time.increaseTo(chainNow + HOUR + 1);
    await f.pool.connect(f.admin).publishResults(boardId, root, "ipfs://entries");
    return { boardId, ranked, proofs };
  }

  it("a placing can be claimed as a memory once the result settles", async () => {
    const f = await setup();
    const { boardId, proofs } = await settledBoard(f, [
      { account: f.alice.address, score: 900, at: 1 },
      { account: f.bob.address, score: 500, at: 2 },
      { account: f.carol.address, score: 100, at: 3 },
    ]);
    await time.increase(24 * HOUR + 1);

    await f.items.connect(f.alice).claimMemory(boardId, 1, proofs.get(f.alice.address.toLowerCase()));
    const id = await f.items.tokenOfOwnerByIndex(f.alice.address, 0);
    const it = await f.items.itemOf(id);
    expect(it.kind).to.equal(KIND.MEMORY);
    expect(it.origin).to.equal(boardId);
    expect(it.forgedBy).to.equal(f.alice.address);
  });

  it("cannot be claimed while the result is still disputable", async () => {
    const f = await setup();
    const { boardId, proofs } = await settledBoard(f, [{ account: f.alice.address, score: 9, at: 1 }]);
    await expect(
      f.items.connect(f.alice).claimMemory(boardId, 1, proofs.get(f.alice.address.toLowerCase()))
    ).to.be.revertedWithCustomError(f.items, "ResultNotSettled");
  });

  it("a cancelled result leaves nothing to claim", async () => {
    const f = await setup();
    const { boardId, proofs } = await settledBoard(f, [{ account: f.alice.address, score: 9, at: 1 }]);
    await f.pool.connect(f.admin).grantRole(await f.pool.GUARDIAN_ROLE(), f.admin.address);
    await f.pool.connect(f.admin).cancelResults(boardId);
    await time.increase(24 * HOUR + 1);
    await expect(
      f.items.connect(f.alice).claimMemory(boardId, 1, proofs.get(f.alice.address.toLowerCase()))
    ).to.be.revertedWithCustomError(f.items, "ResultNotSettled");
  });

  it("one memory per placing, and not somebody else's", async () => {
    const f = await setup();
    const { boardId, proofs } = await settledBoard(f, [
      { account: f.alice.address, score: 900, at: 1 },
      { account: f.bob.address, score: 500, at: 2 },
      { account: f.carol.address, score: 100, at: 3 },
    ]);
    await time.increase(24 * HOUR + 1);
    const pa = proofs.get(f.alice.address.toLowerCase());

    await f.items.connect(f.alice).claimMemory(boardId, 1, pa);
    await expect(f.items.connect(f.alice).claimMemory(boardId, 1, pa))
      .to.be.revertedWithCustomError(f.items, "AlreadyClaimed");
    await expect(f.items.connect(f.bob).claimMemory(boardId, 1, pa))
      .to.be.revertedWithCustomError(f.items, "BadProof");
    await expect(f.items.connect(f.bob).claimMemory(boardId, 1, proofs.get(f.bob.address.toLowerCase())))
      .to.be.revertedWithCustomError(f.items, "BadProof");     // bob was 2nd, not 1st
  });
});

describe("royaltyInfo is consulted once, and distrusted", () => {
  // Slither flagged royaltyInfo being called twice: once inside _split to size
  // the royalty, and again in buy() to find the recipient. Two calls can
  // disagree, and only the first was defended. _split now returns the receiver
  // from the same call that produced the amount. These pin the behaviour that
  // the ERC-20 marketplace did not have at all before.

  async function listThirdParty(f, Factory, seller) {
    const col = await (await ethers.getContractFactory(Factory)).deploy();
    await col.mint(seller.address);
    await f.market.connect(f.admin).setCollectionAllowed(await col.getAddress(), true);
    await col.connect(seller).setApprovalForAll(await f.market.getAddress(), true);
    const tx = await f.market.connect(seller).list(await col.getAddress(), 1n, ARCU(100));
    const rc = await tx.wait();
    const ev = rc.logs.map(l => { try { return f.market.interface.parseLog(l); } catch { return null; } })
                      .find(e => e && e.name === "Listed");
    return { col, id: ev.args.id };
  }

  it("a collection whose royaltyInfo reverts does not brick its own sales", async () => {
    const f = await setup();
    const { id } = await listThirdParty(f, "BadRoyaltyNFT", f.bob);

    // Before the fix this reverted: _split called royaltyInfo without a try.
    const q = await f.market.quote(id);
    expect(q.royalty).to.equal(0n);

    await f.token.connect(f.carol).approve(await f.market.getAddress(), ARCU(100));
    await expect(f.market.connect(f.carol).buy(id)).to.not.be.reverted;
  });

  it("a royalty naming the zero address is ignored rather than paid", async () => {
    const f = await setup();
    const { id } = await listThirdParty(f, "ZeroReceiverRoyaltyNFT", f.bob);

    const q = await f.market.quote(id);
    expect(q.royalty).to.equal(0n);
    // the seller keeps what the bogus royalty would have taken
    expect(q.burned + q.royalty + q.platform + q.toSeller).to.equal(ARCU(100));

    await f.token.connect(f.carol).approve(await f.market.getAddress(), ARCU(100));
    await expect(f.market.connect(f.carol).buy(id)).to.not.be.reverted;
    expect(await f.token.balanceOf(ethers.ZeroAddress)).to.equal(0n);
  });

  it("a well-behaved royalty is still paid, to the address it named", async () => {
    const f = await setup();
    const tokenId = await forgeTo(f, f.bob);
    const id = await listAndApprove(f, f.bob, tokenId, ARCU(100));

    const before = await f.token.balanceOf(f.studio.address);
    await f.token.connect(f.carol).approve(await f.market.getAddress(), ARCU(100));
    await f.market.connect(f.carol).buy(id);

    // 3% of 100, as configured in setup()
    expect(await f.token.balanceOf(f.studio.address) - before).to.equal(ARCU(3));
  });
});

describe("ArcadeUnionMarketplace", () => {
  it("splits a sale into burn, royalty, platform and seller", async () => {
    const f = await setup({ burnBps: 200, platformBps: 100, royaltyBps: 300 });
    const id = await forgeTo(f, f.alice);
    const listing = await listAndApprove(f, f.alice, id, ARCU(10_000));

    const q = await f.market.quote(listing);
    expect(q.burned).to.equal(ARCU(200));      // 2%
    expect(q.royalty).to.equal(ARCU(300));     // 3%
    expect(q.platform).to.equal(ARCU(100));    // 1%
    expect(q.toSeller).to.equal(ARCU(9_400));  // 94%

    const supplyBefore = await f.token.totalSupply();
    const sellerBefore = await f.token.balanceOf(f.alice.address);
    const studioBefore = await f.token.balanceOf(f.studio.address);

    await f.token.connect(f.bob).approve(await f.market.getAddress(), ARCU(10_000));
    await f.market.connect(f.bob).buy(listing);

    expect(await f.items.ownerOf(id)).to.equal(f.bob.address);
    expect((await f.token.balanceOf(f.alice.address)) - sellerBefore).to.equal(ARCU(9_400));
    expect((await f.token.balanceOf(f.studio.address)) - studioBefore).to.equal(ARCU(300));
    expect(await f.token.balanceOf(f.platform.address)).to.equal(ARCU(100));
    // the burn is real: total supply actually fell
    expect(supplyBefore - (await f.token.totalSupply())).to.equal(ARCU(200));
    expect(await f.market.totalBurned()).to.equal(ARCU(200));
  });

  it("nothing is left in the marketplace after a sale", async () => {
    const f = await setup();
    const id = await forgeTo(f, f.alice);
    const listing = await listAndApprove(f, f.alice, id, ARCU(7_777));
    await f.token.connect(f.bob).approve(await f.market.getAddress(), ARCU(7_777));
    await f.market.connect(f.bob).buy(listing);
    expect(await f.token.balanceOf(await f.market.getAddress())).to.equal(0);
  });

  it("a switch of settlement token does not touch a standing listing", async () => {
    const f = await setup();
    const id = await forgeTo(f, f.alice);
    const listing = await listAndApprove(f, f.alice, id, ARCU(1_000));

    const Other = await ethers.getContractFactory("USDCARC");
    const other = await Other.deploy();
    await f.market.connect(f.admin).setDefaultPayToken(await other.getAddress());

    // the listing still settles in what its seller agreed to
    expect((await f.market.listings(listing)).payToken).to.equal(await f.token.getAddress());
    await f.token.connect(f.bob).approve(await f.market.getAddress(), ARCU(1_000));
    await f.market.connect(f.bob).buy(listing);
    expect(await f.items.ownerOf(id)).to.equal(f.bob.address);
  });

  it("caps the total take, however greedy a collection's royalty is", async () => {
    const f = await setup({ burnBps: 200, platformBps: 100, royaltyBps: 9_000 });
    const id = await forgeTo(f, f.alice);
    const listing = await listAndApprove(f, f.alice, id, ARCU(10_000));
    const q = await f.market.quote(listing);
    expect(q.burned + q.royalty + q.platform).to.equal(ARCU(1_000));   // 10% ceiling
    expect(q.toSeller).to.equal(ARCU(9_000));
  });

  it("refuses a fee configuration above the cap", async () => {
    const f = await setup();
    await expect(f.market.connect(f.admin).setFees(600, 500, f.platform.address))
      .to.be.revertedWithCustomError(f.market, "FeesTooHigh");
  });

  it("only allow-listed collections can be listed", async () => {
    const f = await setup();
    const Items = await ethers.getContractFactory("GameItems");
    const rogue = await Items.deploy("Rogue", "RG", "", f.admin.address, await f.pool.getAddress());
    await rogue.connect(f.admin).grantRole(await rogue.FORGER_ROLE(), f.admin.address);
    await rogue.connect(f.admin).forge(f.alice.address, KIND.WEAPON, ethers.id("x"));
    await expect(f.market.connect(f.alice).list(await rogue.getAddress(), 1, ARCU(1)))
      .to.be.revertedWithCustomError(f.market, "CollectionNotAllowed");
  });

  it("cannot list something you do not own, or cancel someone else's listing", async () => {
    const f = await setup();
    const id = await forgeTo(f, f.alice);
    await expect(f.market.connect(f.bob).list(await f.items.getAddress(), id, ARCU(1)))
      .to.be.revertedWithCustomError(f.market, "NotOwner");
    const listing = await listAndApprove(f, f.alice, id, ARCU(1));
    await expect(f.market.connect(f.bob).cancel(listing))
      .to.be.revertedWithCustomError(f.market, "NotSeller");
  });

  it("a listing whose item has moved on cannot be bought", async () => {
    const f = await setup();
    const id = await forgeTo(f, f.alice);
    const listing = await listAndApprove(f, f.alice, id, ARCU(1_000));
    await f.items.connect(f.alice).transferFrom(f.alice.address, f.carol.address, id);
    await f.token.connect(f.bob).approve(await f.market.getAddress(), ARCU(1_000));
    await expect(f.market.connect(f.bob).buy(listing))
      .to.be.revertedWithCustomError(f.market, "NotOwner");
  });

  it("a listing sells once", async () => {
    const f = await setup();
    const id = await forgeTo(f, f.alice);
    const listing = await listAndApprove(f, f.alice, id, ARCU(500));
    await f.token.connect(f.bob).approve(await f.market.getAddress(), ARCU(500));
    await f.market.connect(f.bob).buy(listing);
    await f.token.connect(f.carol).approve(await f.market.getAddress(), ARCU(500));
    await expect(f.market.connect(f.carol).buy(listing))
      .to.be.revertedWithCustomError(f.market, "NotListed");
  });

  it("a cancelled listing cannot be bought", async () => {
    const f = await setup();
    const id = await forgeTo(f, f.alice);
    const listing = await listAndApprove(f, f.alice, id, ARCU(500));
    await f.market.connect(f.alice).cancel(listing);
    await f.token.connect(f.bob).approve(await f.market.getAddress(), ARCU(500));
    await expect(f.market.connect(f.bob).buy(listing))
      .to.be.revertedWithCustomError(f.market, "NotListed");
  });

  it("a memory can be sold like anything else", async () => {
    const f = await setup();
    const boardId = ethers.id("sellable-memory");
    const chainNow = Number(await time.latest());
    await f.pool.connect(f.admin).grantRole(await f.pool.OPERATOR_ROLE(), f.admin.address);
    await f.pool.connect(f.admin).createBoard(boardId, await f.token.getAddress(), f.alice.address,
      chainNow - HOUR, chainNow + HOUR, 24 * HOUR, true, [10_000]);
    await f.token.connect(f.alice).approve(await f.pool.getAddress(), ARCU(100));
    await f.pool.connect(f.alice).fund(boardId, ARCU(100));
    const ranked = rankEntries([{ account: f.alice.address, score: 5, at: 1 }], { places: 1 });
    const { root, proofs } = buildResults(boardId, ranked);
    await time.increaseTo(chainNow + HOUR + 1);
    await f.pool.connect(f.admin).publishResults(boardId, root, "ipfs://x");
    await time.increase(24 * HOUR + 1);

    await f.items.connect(f.alice).claimMemory(boardId, 1, proofs.get(f.alice.address.toLowerCase()));
    const id = await f.items.tokenOfOwnerByIndex(f.alice.address, 0);
    const listing = await listAndApprove(f, f.alice, id, ARCU(2_000));
    await f.token.connect(f.bob).approve(await f.market.getAddress(), ARCU(2_000));
    await f.market.connect(f.bob).buy(listing);

    expect(await f.items.ownerOf(id)).to.equal(f.bob.address);
    // sold on, but it still records who actually earned it
    expect((await f.items.itemOf(id)).forgedBy).to.equal(f.alice.address);
  });
});
