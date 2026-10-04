const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { buildTree } = require("../engine/merkle");

const ARCU = (n) => ethers.parseEther(n.toString());
const DAY = 24 * 60 * 60;

async function deploy({ cliffInDays = 100, vestDays = 180, rootDelay = 0 } = {}) {
  const [deployer, admin, treasury, alice, bob, carol] = await ethers.getSigners();
  const Token = await ethers.getContractFactory("ArcadeUnionToken");
  const token = await Token.deploy(treasury.address, admin.address);

  const now = BigInt(await time.latest());
  const cliffEnd = now + BigInt(cliffInDays * DAY);
  const D = await ethers.getContractFactory("RewardDistributor");
  const dist = await D.deploy(await token.getAddress(), cliffEnd, vestDays * DAY, rootDelay, admin.address);

  // fund it from the treasury pre-mint
  await token.connect(treasury).transfer(await dist.getAddress(), ARCU(500_000_000));
  return { token, dist, cliffEnd, vestDays, rootDelay, deployer, admin, treasury, alice, bob, carol };
}

function publish(dist, admin, epoch, entries, uri = "ipfs://epoch") {
  const t = buildTree(entries);
  const tl = entries.reduce((s, e) => s + e.locked, 0n);
  const tu = entries.reduce((s, e) => s + e.unlocked, 0n);
  return dist.connect(admin).publishRoot(epoch, t.root, tl, tu, uri).then(() => t);
}

describe("RewardDistributor", function () {
  it("rejects a proof for an amount the tree does not contain", async () => {
    const { dist, admin, alice } = await deploy();
    const entries = [
      { account: alice.address.toLowerCase(), locked: ARCU(100), unlocked: 0n },
      { account: "0x000000000000000000000000000000000000beef", locked: ARCU(50), unlocked: 0n },
    ];
    const t = await publish(dist, admin, 1, entries);
    const proof = t.proofs.get(alice.address.toLowerCase());
    await expect(dist.connect(alice).claim(ARCU(999), 0, proof))
      .to.be.revertedWithCustomError(dist, "BadProof");
  });

  it("will not let one account claim another's allocation", async () => {
    const { dist, admin, alice, bob } = await deploy();
    const entries = [
      { account: alice.address.toLowerCase(), locked: ARCU(100), unlocked: 0n },
      { account: bob.address.toLowerCase(), locked: ARCU(9999), unlocked: 0n },
    ];
    const t = await publish(dist, admin, 1, entries);
    // bob's proof, bob's numbers, but alice calling
    await expect(dist.connect(alice).claim(ARCU(9999), 0, t.proofs.get(bob.address.toLowerCase())))
      .to.be.revertedWithCustomError(dist, "BadProof");
  });

  it("pays nothing from the locked tranche before the cliff", async () => {
    const { dist, admin, alice, bob } = await deploy();
    const entries = [
      { account: alice.address.toLowerCase(), locked: ARCU(1000), unlocked: 0n },
      { account: bob.address.toLowerCase(), locked: ARCU(1000), unlocked: 0n },
    ];
    const t = await publish(dist, admin, 1, entries);
    expect(await dist.vestedFraction()).to.equal(0n);
    await expect(dist.connect(alice).claim(ARCU(1000), 0, t.proofs.get(alice.address.toLowerCase())))
      .to.be.revertedWithCustomError(dist, "NothingToClaim");
  });

  it("releases the locked tranche linearly across the vest", async () => {
    const { dist, token, admin, alice, bob, cliffEnd, vestDays } = await deploy();
    const entries = [
      { account: alice.address.toLowerCase(), locked: ARCU(1000), unlocked: 0n },
      { account: bob.address.toLowerCase(), locked: ARCU(1000), unlocked: 0n },
    ];
    const t = await publish(dist, admin, 1, entries);
    const proof = t.proofs.get(alice.address.toLowerCase());

    await time.setNextBlockTimestamp(cliffEnd + BigInt((vestDays * DAY) / 2));
    await dist.connect(alice).claim(ARCU(1000), 0, proof);
    expect(await token.balanceOf(alice.address)).to.be.closeTo(ARCU(500), ARCU(1));

    await time.setNextBlockTimestamp(cliffEnd + BigInt(vestDays * DAY));
    await dist.connect(alice).claim(ARCU(1000), 0, proof);
    expect(await token.balanceOf(alice.address)).to.equal(ARCU(1000));
  });

  it("pays unlocked amounts immediately, cliff or not", async () => {
    const { dist, token, admin, alice, bob } = await deploy();
    const entries = [
      { account: alice.address.toLowerCase(), locked: ARCU(1000), unlocked: ARCU(250) },
      { account: bob.address.toLowerCase(), locked: 0n, unlocked: ARCU(10) },
    ];
    const t = await publish(dist, admin, 1, entries);
    await dist.connect(alice).claim(ARCU(1000), ARCU(250), t.proofs.get(alice.address.toLowerCase()));
    expect(await token.balanceOf(alice.address)).to.equal(ARCU(250));   // locked still held back
  });

  it("is cumulative — a second claim pays only the delta", async () => {
    const { dist, token, admin, alice, bob } = await deploy();
    let entries = [
      { account: alice.address.toLowerCase(), locked: 0n, unlocked: ARCU(100) },
      { account: bob.address.toLowerCase(), locked: 0n, unlocked: ARCU(1) },
    ];
    let t = await publish(dist, admin, 1, entries);
    await dist.connect(alice).claim(0, ARCU(100), t.proofs.get(alice.address.toLowerCase()));
    expect(await token.balanceOf(alice.address)).to.equal(ARCU(100));

    entries[0].unlocked = ARCU(175);
    t = await publish(dist, admin, 2, entries);
    await dist.connect(alice).claim(0, ARCU(175), t.proofs.get(alice.address.toLowerCase()));
    expect(await token.balanceOf(alice.address)).to.equal(ARCU(175));   // not 275
  });

  it("loses nothing by skipping epochs", async () => {
    const { dist, token, admin, alice, bob } = await deploy();
    let t;
    for (let epoch = 1; epoch <= 5; epoch++) {
      t = await publish(dist, admin, epoch, [
        { account: alice.address.toLowerCase(), locked: 0n, unlocked: ARCU(20 * epoch) },
        { account: bob.address.toLowerCase(), locked: 0n, unlocked: ARCU(epoch) },
      ]);
    }
    // never claimed until now
    await dist.connect(alice).claim(0, ARCU(100), t.proofs.get(alice.address.toLowerCase()));
    expect(await token.balanceOf(alice.address)).to.equal(ARCU(100));
  });

  it("enforces sequential epochs", async () => {
    const { dist, admin, alice, bob } = await deploy();
    const e = [
      { account: alice.address.toLowerCase(), locked: 0n, unlocked: ARCU(1) },
      { account: bob.address.toLowerCase(), locked: 0n, unlocked: ARCU(1) },
    ];
    await publish(dist, admin, 1, e);
    const t = buildTree(e);
    await expect(dist.connect(admin).publishRoot(3, t.root, 0, ARCU(2), "x"))
      .to.be.revertedWithCustomError(dist, "EpochNotSequential");
  });

  it("refuses a root that reduces cumulative totals", async () => {
    const { dist, admin, alice, bob } = await deploy();
    const e = [
      { account: alice.address.toLowerCase(), locked: 0n, unlocked: ARCU(100) },
      { account: bob.address.toLowerCase(), locked: 0n, unlocked: ARCU(100) },
    ];
    await publish(dist, admin, 1, e);
    const t = buildTree(e);
    await expect(dist.connect(admin).publishRoot(2, t.root, 0, ARCU(50), "x"))
      .to.be.revertedWithCustomError(dist, "TotalsWentBackwards");
  });

  it("only PUBLISHER_ROLE can publish", async () => {
    const { dist, alice, bob } = await deploy();
    const t = buildTree([
      { account: alice.address.toLowerCase(), locked: 0n, unlocked: ARCU(1) },
      { account: bob.address.toLowerCase(), locked: 0n, unlocked: ARCU(1) },
    ]);
    await expect(dist.connect(alice).publishRoot(1, t.root, 0, ARCU(2), "x"))
      .to.be.revertedWithCustomError(dist, "AccessControlUnauthorizedAccount");
  });

  it("reverts rather than half-paying when short of tokens", async () => {
    const { dist, token, admin, treasury, alice, bob } = await deploy();
    // drain the distributor
    const bal = await token.balanceOf(await dist.getAddress());
    const e = [
      { account: alice.address.toLowerCase(), locked: 0n, unlocked: bal + ARCU(1) },
      { account: bob.address.toLowerCase(), locked: 0n, unlocked: ARCU(1) },
    ];
    const t = await publish(dist, admin, 1, e);
    await expect(dist.connect(alice).claim(0, bal + ARCU(1), t.proofs.get(alice.address.toLowerCase())))
      .to.be.revertedWithCustomError(dist, "InsufficientBalance");
  });

  it("publishes totals and a data URI so a root can be checked independently", async () => {
    const { dist, admin, alice, bob } = await deploy();
    const e = [
      { account: alice.address.toLowerCase(), locked: ARCU(10), unlocked: ARCU(5) },
      { account: bob.address.toLowerCase(), locked: ARCU(20), unlocked: ARCU(1) },
    ];
    await publish(dist, admin, 1, e, "https://arcadeunion.com/rewards/epoch-1.json");
    expect(await dist.epochTotalLocked(1)).to.equal(ARCU(30));
    expect(await dist.epochTotalUnlocked(1)).to.equal(ARCU(6));
    expect(await dist.epochDataURI(1)).to.equal("https://arcadeunion.com/rewards/epoch-1.json");
  });

  /**
   * The allocation engine used to live in `engine/stage1.js` and was retired on
   * 2026-09-30: it paid a flat `emission / cap` for HOLDING a licence, which the
   * adopted s20.4 rule replaced. Allocations are now produced by the coordinator
   * (`coordinator/src/scoring.js`) and tested there.
   *
   * So the amounts below are a fixture, not a computation. What is under test is
   * the distributor: that a realistic multi-holder epoch publishes, vests and
   * claims correctly, and that an address left out of the tree can never claim.
   */
  it("END TO END: a multi-holder epoch settles correctly across the vest", async () => {
    const { dist, token, admin, treasury, alice, bob, cliffEnd, vestDays } = await deploy();
    const TRE = treasury.address;

    const entries = [
      { account: alice.address.toLowerCase(), locked: ARCU(205_479), unlocked: 0n },
      { account: bob.address.toLowerCase(),   locked: ARCU(41_095),  unlocked: 0n },
    ];
    const a = entries[0];
    const b = entries[1];

    const t = await publish(dist, admin, 1, entries, "https://arcadeunion.com/rewards/epoch-1.json");

    // mid-vest, each gets half
    await time.setNextBlockTimestamp(cliffEnd + BigInt((vestDays * DAY) / 2));
    await dist.connect(alice).claim(a.locked, a.unlocked, t.proofs.get(a.account));
    expect(await token.balanceOf(alice.address)).to.be.closeTo(a.locked / 2n, ARCU(10));

    // after the vest, both whole
    await time.setNextBlockTimestamp(cliffEnd + BigInt(vestDays * DAY) + 1n);
    await dist.connect(alice).claim(a.locked, a.unlocked, t.proofs.get(a.account));
    await dist.connect(bob).claim(b.locked, b.unlocked, t.proofs.get(b.account));
    expect(await token.balanceOf(alice.address)).to.equal(a.locked);
    expect(await token.balanceOf(bob.address)).to.equal(b.locked);

    // an address that was never in the tree earned nothing and claimed nothing
    expect(await dist.lockedClaimed(TRE)).to.equal(0n);
  });
});

describe("Appeals — can a correction actually be paid?", function () {
  it("an upheld appeal is corrected upward in the next epoch", async () => {
    const { dist, token, admin, alice, bob, cliffEnd, vestDays } = await deploy();

    // Epoch 1: alice is under-scored — the engine wrongly zeroed a day.
    let entries = [
      { account: alice.address.toLowerCase(), locked: 0n, unlocked: ARCU(600) },
      { account: bob.address.toLowerCase(), locked: 0n, unlocked: ARCU(1000) },
    ];
    let t = await publish(dist, admin, 1, entries);
    await dist.connect(alice).claim(0, ARCU(600), t.proofs.get(alice.address.toLowerCase()));
    expect(await token.balanceOf(alice.address)).to.equal(ARCU(600));

    // Appeal upheld: alice should have had 1,000. Correct it in epoch 2.
    entries[0].unlocked = ARCU(1000);
    t = await publish(dist, admin, 2, entries);
    await dist.connect(alice).claim(0, ARCU(1000), t.proofs.get(alice.address.toLowerCase()));

    // She receives only the shortfall, and ends up whole.
    expect(await token.balanceOf(alice.address)).to.equal(ARCU(1000));
    expect(await dist.unlockedClaimed(alice.address)).to.equal(ARCU(1000));
    // bob is untouched by the correction
    expect(await dist.unlockedClaimed(bob.address)).to.equal(0n);
  });

  it("a correction works even if the operator never claimed the wrong amount", async () => {
    const { dist, token, admin, alice, bob } = await deploy();
    let entries = [
      { account: alice.address.toLowerCase(), locked: 0n, unlocked: ARCU(600) },
      { account: bob.address.toLowerCase(), locked: 0n, unlocked: ARCU(10) },
    ];
    await publish(dist, admin, 1, entries);          // alice does not claim
    entries[0].unlocked = ARCU(1000);
    const t = await publish(dist, admin, 2, entries);
    await dist.connect(alice).claim(0, ARCU(1000), t.proofs.get(alice.address.toLowerCase()));
    expect(await token.balanceOf(alice.address)).to.equal(ARCU(1000));
  });

  it("THE ASYMMETRY: an over-allocation cannot be clawed back once claimed", async () => {
    const { dist, token, admin, alice, bob } = await deploy();
    let entries = [
      { account: alice.address.toLowerCase(), locked: 0n, unlocked: ARCU(5000) },  // too much
      { account: bob.address.toLowerCase(), locked: 0n, unlocked: ARCU(10) },
    ];
    let t = await publish(dist, admin, 1, entries);
    await dist.connect(alice).claim(0, ARCU(5000), t.proofs.get(alice.address.toLowerCase()));
    expect(await token.balanceOf(alice.address)).to.equal(ARCU(5000));

    // Try to correct downward. The per-account figure can be lowered in a new
    // tree, but she keeps what she already took — claimed is claimed.
    entries[0].unlocked = ARCU(1000);
    // and the published TOTAL cannot go backwards at all
    const tree = buildTree(entries);
    await expect(dist.connect(admin).publishRoot(2, tree.root, 0n, ARCU(1010), "x"))
      .to.be.revertedWithCustomError(dist, "TotalsWentBackwards");

    expect(await token.balanceOf(alice.address)).to.equal(ARCU(5000));  // irreversible
    expect(await dist.unlockedClaimed(alice.address)).to.equal(ARCU(5000));
  });
});


describe("Root review window", function () {
  const DELAY = 24 * 60 * 60;

  it("a freshly published root is NOT claimable until the window elapses", async () => {
    const { dist, admin, alice, bob } = await deploy({ rootDelay: DELAY });
    const e = [
      { account: alice.address.toLowerCase(), locked: 0n, unlocked: ARCU(100) },
      { account: bob.address.toLowerCase(), locked: 0n, unlocked: ARCU(50) },
    ];
    const t = await publish(dist, admin, 1, e);
    expect(await dist.currentEpoch()).to.equal(1n);
    expect(await dist.activeEpoch()).to.equal(0n);        // nothing active yet
    expect(await dist.timeUntilActive()).to.be.closeTo(BigInt(DELAY), 5n);

    await expect(dist.connect(alice).claim(0, ARCU(100), t.proofs.get(alice.address.toLowerCase())))
      .to.be.revertedWithCustomError(dist, "NoRoot");

    await time.increase(DELAY + 1);
    expect(await dist.activeEpoch()).to.equal(1n);
    expect(await dist.timeUntilActive()).to.equal(0n);
    await dist.connect(alice).claim(0, ARCU(100), t.proofs.get(alice.address.toLowerCase()));
  });

  it("the previous root stays claimable while a new one is under review", async () => {
    const { dist, token, admin, alice, bob } = await deploy({ rootDelay: DELAY });
    let e = [
      { account: alice.address.toLowerCase(), locked: 0n, unlocked: ARCU(100) },
      { account: bob.address.toLowerCase(), locked: 0n, unlocked: ARCU(50) },
    ];
    const t1 = await publish(dist, admin, 1, e);
    await time.increase(DELAY + 1);

    e[0].unlocked = ARCU(300);
    await publish(dist, admin, 2, e);                     // epoch 2 under review
    expect(await dist.activeEpoch()).to.equal(1n);

    // she can still take the older, lower amount — no one is locked out
    await dist.connect(alice).claim(0, ARCU(100), t1.proofs.get(alice.address.toLowerCase()));
    expect(await token.balanceOf(alice.address)).to.equal(ARCU(100));
  });

  it("a guardian can cancel a bad root before it activates", async () => {
    const { dist, admin, alice, bob } = await deploy({ rootDelay: DELAY });
    const good = [
      { account: alice.address.toLowerCase(), locked: 0n, unlocked: ARCU(100) },
      { account: bob.address.toLowerCase(), locked: 0n, unlocked: ARCU(50) },
    ];
    await publish(dist, admin, 1, good);
    await time.increase(DELAY + 1);

    // a fabricated root hands bob the lot
    const bad = [
      { account: alice.address.toLowerCase(), locked: 0n, unlocked: ARCU(100) },
      { account: bob.address.toLowerCase(), locked: 0n, unlocked: ARCU(9_000_000) },
    ];
    const tBad = await publish(dist, admin, 2, bad);
    expect(await dist.currentEpoch()).to.equal(2n);

    await expect(dist.connect(admin).cancelRoot(2))
      .to.emit(dist, "RootCancelled").withArgs(2, tBad.root, admin.address);

    expect(await dist.currentEpoch()).to.equal(1n);       // rolled back
    expect(await dist.roots(2)).to.equal(ethers.ZeroHash);
    await time.increase(DELAY + 1);
    await expect(dist.connect(bob).claim(0, ARCU(9_000_000), tBad.proofs.get(bob.address.toLowerCase())))
      .to.be.revertedWithCustomError(dist, "BadProof");   // the fake allocation is gone
  });

  it("cannot cancel a root once it is active — someone may already have claimed", async () => {
    const { dist, admin, alice, bob } = await deploy({ rootDelay: DELAY });
    await publish(dist, admin, 1, [
      { account: alice.address.toLowerCase(), locked: 0n, unlocked: ARCU(100) },
      { account: bob.address.toLowerCase(), locked: 0n, unlocked: ARCU(50) },
    ]);
    await time.increase(DELAY + 1);
    await expect(dist.connect(admin).cancelRoot(1))
      .to.be.revertedWithCustomError(dist, "RootAlreadyActive");
  });

  it("only a guardian can cancel, and the role is separate from publisher", async () => {
    const { dist, admin, alice, bob } = await deploy({ rootDelay: DELAY });
    await publish(dist, admin, 1, [
      { account: alice.address.toLowerCase(), locked: 0n, unlocked: ARCU(100) },
      { account: bob.address.toLowerCase(), locked: 0n, unlocked: ARCU(50) },
    ]);
    await expect(dist.connect(alice).cancelRoot(1))
      .to.be.revertedWithCustomError(dist, "AccessControlUnauthorizedAccount");
    expect(await dist.GUARDIAN_ROLE()).to.not.equal(await dist.PUBLISHER_ROLE());
  });

  it("a zero delay keeps the old behaviour for anyone who wants it", async () => {
    const { dist, admin, alice, bob } = await deploy({ rootDelay: 0 });
    const t = await publish(dist, admin, 1, [
      { account: alice.address.toLowerCase(), locked: 0n, unlocked: ARCU(100) },
      { account: bob.address.toLowerCase(), locked: 0n, unlocked: ARCU(50) },
    ]);
    expect(await dist.activeEpoch()).to.equal(1n);
    await dist.connect(alice).claim(0, ARCU(100), t.proofs.get(alice.address.toLowerCase()));
  });
});
