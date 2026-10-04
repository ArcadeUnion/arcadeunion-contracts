const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const {
  curves, rankEntries, buildResults, payouts, verifyResults, normaliseBps,
} = require("../engine/leaderboard");

const ARCU = (n) => ethers.parseEther(n.toString());
const HOUR = 3600;
const DAY = 24 * HOUR;
const id = (s) => ethers.id(s);

async function setup() {
  const [deployer, admin, operator, guardian, sponsor, alice, bob, carol, dave] =
    await ethers.getSigners();

  const Token = await ethers.getContractFactory("ArcadeUnionToken");
  const token = await Token.deploy(sponsor.address, admin.address);   // sponsor holds the pre-mint

  const Pool = await ethers.getContractFactory("LeaderboardPrizePool");
  const pool = await Pool.deploy(admin.address);
  await pool.connect(admin).grantRole(await pool.OPERATOR_ROLE(), operator.address);
  await pool.connect(admin).grantRole(await pool.GUARDIAN_ROLE(), guardian.address);

  return { token, pool, deployer, admin, operator, guardian, sponsor, alice, bob, carol, dave };
}

async function makeBoard(f, {
  boardId = id("season-1"), shareBps = curves.podium(), highScoreWins = true,
  disputeWindow = 24 * HOUR, lasts = 7 * DAY, fundAmount = ARCU(30_000),
} = {}) {
  const now = BigInt(await time.latest());
  const opensAt = now + 10n;
  const closesAt = opensAt + BigInt(lasts);
  await f.pool.connect(f.operator).createBoard(
    boardId, await f.token.getAddress(), f.sponsor.address,
    opensAt, closesAt, disputeWindow, highScoreWins, shareBps
  );
  if (fundAmount > 0n) {
    await f.token.connect(f.sponsor).approve(await f.pool.getAddress(), fundAmount);
    await f.pool.connect(f.sponsor).fund(boardId, fundAmount);
  }
  return { boardId, opensAt, closesAt, disputeWindow, shareBps };
}

async function settle(f, board, entries, opts = {}) {
  await time.increaseTo(board.closesAt + 1n);
  const winners = rankEntries(entries, {
    highScoreWins: opts.highScoreWins ?? true, places: board.shareBps.length,
  });
  const { root, proofs } = buildResults(board.boardId, winners);
  await f.pool.connect(f.operator).publishResults(board.boardId, root, "ipfs://entries");
  return { winners, root, proofs };
}

describe("LeaderboardPrizePool", () => {
  describe("payout curves", () => {
    it("accepts any curve that sums to 10,000", async () => {
      const f = await setup();
      for (const [name, c] of [
        ["winner take all", curves.winnerTakeAll()],
        ["podium", curves.podium()],
        ["top 10 equal", curves.equalSplit(10)],
        ["top 10 decaying", curves.decaying(10)],
      ]) {
        const boardId = id("curve:" + name);
        await makeBoard(f, { boardId, shareBps: c, fundAmount: 0n });
        expect(await f.pool.places(boardId)).to.equal(c.length);
      }
    });

    it("rejects curves that do not sum to 10,000, and places worth nothing", async () => {
      const f = await setup();
      const now = BigInt(await time.latest());
      const bad = async (shares) =>
        f.pool.connect(f.operator).createBoard(
          id("bad" + shares.join("-")), await f.token.getAddress(), f.sponsor.address,
          now + 10n, now + 1000n, 24 * HOUR, true, shares
        );
      await expect(bad([5000, 3000])).to.be.revertedWithCustomError(f.pool, "BadShares");
      await expect(bad([6000, 3000, 2000])).to.be.revertedWithCustomError(f.pool, "BadShares");
      await expect(bad([10000, 0])).to.be.revertedWithCustomError(f.pool, "BadShares");
      await expect(bad([])).to.be.revertedWithCustomError(f.pool, "BadShares");
    });

    it("a dispute window below the minimum is refused", async () => {
      const f = await setup();
      const now = BigInt(await time.latest());
      await expect(f.pool.connect(f.operator).createBoard(
        id("hasty"), await f.token.getAddress(), f.sponsor.address,
        now + 10n, now + 1000n, 60, true, curves.podium()
      )).to.be.revertedWithCustomError(f.pool, "DisputeWindowTooShort");
    });
  });

  describe("funding", () => {
    it("anyone can top up a board, and the pot is the sum", async () => {
      const f = await setup();
      const board = await makeBoard(f, { fundAmount: ARCU(10_000) });
      await f.token.connect(f.sponsor).transfer(f.dave.address, ARCU(5_000));
      await f.token.connect(f.dave).approve(await f.pool.getAddress(), ARCU(5_000));
      await f.pool.connect(f.dave).fund(board.boardId, ARCU(5_000));
      expect((await f.pool.getBoard(board.boardId)).funded).to.equal(ARCU(15_000));
    });

    it("funding stops once results are published, so amounts cannot shift under winners", async () => {
      const f = await setup();
      const board = await makeBoard(f);
      await settle(f, board, [{ account: f.alice.address, score: 100, at: 1 }]);
      await f.token.connect(f.sponsor).approve(await f.pool.getAddress(), ARCU(1));
      await expect(f.pool.connect(f.sponsor).fund(board.boardId, ARCU(1)))
        .to.be.revertedWithCustomError(f.pool, "AlreadyPublished");
    });
  });

  describe("publishing", () => {
    it("cannot publish before the board closes", async () => {
      const f = await setup();
      const board = await makeBoard(f);
      await expect(
        f.pool.connect(f.operator).publishResults(board.boardId, id("x"), "ipfs://x")
      ).to.be.revertedWithCustomError(f.pool, "NotClosed");
    });

    it("cannot publish an unfunded board", async () => {
      const f = await setup();
      const board = await makeBoard(f, { boardId: id("empty"), fundAmount: 0n });
      await time.increaseTo(board.closesAt + 1n);
      await expect(
        f.pool.connect(f.operator).publishResults(board.boardId, id("x"), "ipfs://x")
      ).to.be.revertedWithCustomError(f.pool, "NothingToPay");
    });

    it("only an operator can publish", async () => {
      const f = await setup();
      const board = await makeBoard(f);
      await time.increaseTo(board.closesAt + 1n);
      await expect(
        f.pool.connect(f.alice).publishResults(board.boardId, id("x"), "ipfs://x")
      ).to.be.reverted;
    });
  });

  describe("claiming", () => {
    const entries = (f) => ([
      { account: f.alice.address, score: 900, at: 100 },
      { account: f.bob.address,   score: 700, at: 120 },
      { account: f.carol.address, score: 500, at: 130 },
      { account: f.dave.address,  score: 100, at: 140 },   // outside the podium
    ]);

    it("pays exactly the curve's share of the frozen pot", async () => {
      const f = await setup();
      const board = await makeBoard(f, { fundAmount: ARCU(30_000) });
      const { winners, proofs } = await settle(f, board, entries(f));
      await time.increase(board.disputeWindow + 1);

      const expected = payouts(ARCU(30_000), board.shareBps).amounts;
      for (const w of winners) {
        const signer = [f.alice, f.bob, f.carol].find(
          (s) => s.address.toLowerCase() === w.account.toLowerCase());
        const before = await f.token.balanceOf(w.account);
        await f.pool.connect(signer).claim(board.boardId, w.rank, proofs.get(w.account.toLowerCase()));
        expect((await f.token.balanceOf(w.account)) - before).to.equal(expected[w.rank - 1]);
      }
      expect(await f.token.balanceOf(f.alice.address)).to.equal(ARCU(15_000)); // 50%
      expect(await f.token.balanceOf(f.bob.address)).to.equal(ARCU(9_000));    // 30%
      expect(await f.token.balanceOf(f.carol.address)).to.equal(ARCU(6_000));  // 20%
    });

    it("nothing can be claimed during the dispute window", async () => {
      const f = await setup();
      const board = await makeBoard(f);
      const { proofs } = await settle(f, board, entries(f));
      await expect(
        f.pool.connect(f.alice).claim(board.boardId, 1, proofs.get(f.alice.address.toLowerCase()))
      ).to.be.revertedWithCustomError(f.pool, "StillInDispute");
    });

    it("a winner cannot claim twice", async () => {
      const f = await setup();
      const board = await makeBoard(f);
      const { proofs } = await settle(f, board, entries(f));
      await time.increase(board.disputeWindow + 1);
      const proof = proofs.get(f.alice.address.toLowerCase());
      await f.pool.connect(f.alice).claim(board.boardId, 1, proof);
      await expect(f.pool.connect(f.alice).claim(board.boardId, 1, proof))
        .to.be.revertedWithCustomError(f.pool, "AlreadyClaimed");
    });

    it("a winner cannot promote themselves to a better place", async () => {
      const f = await setup();
      const board = await makeBoard(f);
      const { proofs } = await settle(f, board, entries(f));
      await time.increase(board.disputeWindow + 1);
      // Bob came second; his proof is for rank 2 and only rank 2.
      await expect(
        f.pool.connect(f.bob).claim(board.boardId, 1, proofs.get(f.bob.address.toLowerCase()))
      ).to.be.revertedWithCustomError(f.pool, "BadProof");
    });

    it("someone off the board cannot claim with another player's proof", async () => {
      const f = await setup();
      const board = await makeBoard(f);
      const { proofs } = await settle(f, board, entries(f));
      await time.increase(board.disputeWindow + 1);
      await expect(
        f.pool.connect(f.dave).claim(board.boardId, 1, proofs.get(f.alice.address.toLowerCase()))
      ).to.be.revertedWithCustomError(f.pool, "BadProof");
    });

    it("a rank beyond the paid places is refused", async () => {
      const f = await setup();
      const board = await makeBoard(f);
      const { proofs } = await settle(f, board, entries(f));
      await time.increase(board.disputeWindow + 1);
      await expect(
        f.pool.connect(f.alice).claim(board.boardId, 4, proofs.get(f.alice.address.toLowerCase()))
      ).to.be.revertedWithCustomError(f.pool, "BadRank");
    });

    it("a proof from one board does not work on another", async () => {
      const f = await setup();
      const a = await makeBoard(f, { boardId: id("season-a") });
      const b = await makeBoard(f, { boardId: id("season-b") });
      const settledA = await settle(f, a, entries(f));
      await f.pool.connect(f.operator).publishResults(b.boardId, settledA.root, "ipfs://copied");
      await time.increase(b.disputeWindow + 1);
      // Same root, but the leaf is bound to the board id, so it does not verify.
      await expect(
        f.pool.connect(f.alice).claim(b.boardId, 1, settledA.proofs.get(f.alice.address.toLowerCase()))
      ).to.be.revertedWithCustomError(f.pool, "BadProof");
    });
  });

  describe("the dispute window", () => {
    it("a guardian can void a bad result before anything is claimable", async () => {
      const f = await setup();
      const board = await makeBoard(f);
      const { proofs } = await settle(f, board, [{ account: f.alice.address, score: 1, at: 1 }]);
      await f.pool.connect(f.guardian).cancelResults(board.boardId);
      await time.increase(board.disputeWindow + 1);
      await expect(
        f.pool.connect(f.alice).claim(board.boardId, 1, proofs.get(f.alice.address.toLowerCase()))
      ).to.be.revertedWithCustomError(f.pool, "ResultsAreCancelled");
    });

    it("cannot cancel once the window has passed — someone may already have been paid", async () => {
      const f = await setup();
      const board = await makeBoard(f);
      await settle(f, board, [{ account: f.alice.address, score: 1, at: 1 }]);
      await time.increase(board.disputeWindow + 1);
      await expect(f.pool.connect(f.guardian).cancelResults(board.boardId))
        .to.be.revertedWithCustomError(f.pool, "StillInDispute");
    });

    it("the operator cannot cancel its own result", async () => {
      const f = await setup();
      const board = await makeBoard(f);
      await settle(f, board, [{ account: f.alice.address, score: 1, at: 1 }]);
      await expect(f.pool.connect(f.operator).cancelResults(board.boardId)).to.be.reverted;
    });

    it("a cancelled board cannot be quietly re-published with a different result", async () => {
      const f = await setup();
      const board = await makeBoard(f);
      await settle(f, board, [{ account: f.alice.address, score: 1, at: 1 }]);
      await f.pool.connect(f.guardian).cancelResults(board.boardId);
      await expect(
        f.pool.connect(f.operator).publishResults(board.boardId, id("second-try"), "ipfs://again")
      ).to.be.revertedWithCustomError(f.pool, "ResultsAreCancelled");
    });
  });

  describe("reclaiming", () => {
    it("a cancelled board's pot goes back to the funder", async () => {
      const f = await setup();
      const board = await makeBoard(f, { fundAmount: ARCU(30_000) });
      await settle(f, board, [{ account: f.alice.address, score: 1, at: 1 }]);
      await f.pool.connect(f.guardian).cancelResults(board.boardId);
      const before = await f.token.balanceOf(f.sponsor.address);
      await f.pool.connect(f.sponsor).reclaim(board.boardId, 30 * DAY);
      expect((await f.token.balanceOf(f.sponsor.address)) - before).to.equal(ARCU(30_000));
    });

    it("only the funder can reclaim", async () => {
      const f = await setup();
      const board = await makeBoard(f);
      await settle(f, board, [{ account: f.alice.address, score: 1, at: 1 }]);
      await f.pool.connect(f.guardian).cancelResults(board.boardId);
      await expect(f.pool.connect(f.dave).reclaim(board.boardId, 30 * DAY))
        .to.be.revertedWithCustomError(f.pool, "NotFunder");
    });

    it("unclaimed prizes return only after a real grace period", async () => {
      const f = await setup();
      const board = await makeBoard(f, { fundAmount: ARCU(30_000) });
      await settle(f, board, entriesOf(f));
      await time.increase(board.disputeWindow + 1);
      await expect(f.pool.connect(f.sponsor).reclaim(board.boardId, 1 * DAY))
        .to.be.revertedWithCustomError(f.pool, "StillInDispute");
      await time.increase(31 * DAY);
      const before = await f.token.balanceOf(f.sponsor.address);
      await f.pool.connect(f.sponsor).reclaim(board.boardId, 30 * DAY);
      expect((await f.token.balanceOf(f.sponsor.address)) - before).to.equal(ARCU(30_000));
    });

    function entriesOf(f) {
      return [{ account: f.alice.address, score: 900, at: 100 },
              { account: f.bob.address, score: 700, at: 120 },
              { account: f.carol.address, score: 500, at: 130 }];
    }
  });
});

describe("ranking engine", () => {
  const A = "0x" + "a".repeat(40), B = "0x" + "b".repeat(40), C = "0x" + "c".repeat(40);

  it("ranks high-score-wins boards the obvious way", () => {
    const r = rankEntries([
      { account: A, score: 10, at: 1 },
      { account: B, score: 30, at: 2 },
      { account: C, score: 20, at: 3 },
    ], { places: 3 });
    expect(r.map((x) => x.rank)).to.deep.equal([1, 2, 3]);
    expect(r[0].account.toLowerCase()).to.equal(B);
  });

  it("ranks time trials the other way up", () => {
    const r = rankEntries([
      { account: A, score: 95, at: 1 },
      { account: B, score: 61, at: 2 },
      { account: C, score: 78, at: 3 },
    ], { places: 3, highScoreWins: false });
    expect(r[0].account.toLowerCase()).to.equal(B);   // fastest time
    expect(r[2].account.toLowerCase()).to.equal(A);
  });

  it("breaks ties by who got there first", () => {
    const r = rankEntries([
      { account: A, score: 50, at: 200 },
      { account: B, score: 50, at: 100 },
    ], { places: 2 });
    expect(r[0].account.toLowerCase()).to.equal(B);
  });

  it("keeps one place per account, so nobody sweeps the podium", () => {
    const r = rankEntries([
      { account: A, score: 100, at: 1 },
      { account: A, score: 90, at: 2 },
      { account: A, score: 80, at: 3 },
      { account: B, score: 70, at: 4 },
    ], { places: 3 });
    expect(r).to.have.length(2);
    expect(r[0].score).to.equal(100n);
  });

  it("handles scores too large for a JS number", () => {
    const big = 2n ** 70n;
    const r = rankEntries([
      { account: A, score: big, at: 1 },
      { account: B, score: big + 1n, at: 2 },
    ], { places: 2 });
    expect(r[0].account.toLowerCase()).to.equal(B);
  });

  it("rebuilds a published root from the published entries", () => {
    const boardId = ethers.id("verify-me");
    const entries = [
      { account: A, score: 10, at: 1 }, { account: B, score: 30, at: 2 }, { account: C, score: 20, at: 3 },
    ];
    const winners = rankEntries(entries, { places: 3 });
    const { root } = buildResults(boardId, winners);
    expect(verifyResults(boardId, entries, { places: 3 }, root).ok).to.equal(true);
  });

  it("catches a ranking that does not match its entries", () => {
    const boardId = ethers.id("tampered");
    const entries = [{ account: A, score: 10, at: 1 }, { account: B, score: 30, at: 2 }];
    // Operator publishes A first despite B scoring higher.
    const lie = [{ account: A, rank: 1 }, { account: B, rank: 2 }];
    const { root } = buildResults(boardId, lie);
    expect(verifyResults(boardId, entries, { places: 2 }, root).ok).to.equal(false);
  });

  it("every curve normalises to exactly 10,000 with no empty places", () => {
    for (let n = 1; n <= 60; n++) {
      for (const c of [curves.equalSplit(n), curves.decaying(n, 0.6), curves.decaying(n, 0.85)]) {
        expect(c.reduce((a, b) => a + b, 0), `n=${n}`).to.equal(10_000);
        expect(Math.min(...c), `n=${n}`).to.be.greaterThan(0);
        expect(c.length).to.equal(n);
      }
    }
  });

  it("refuses a curve with more places than basis points", () => {
    expect(() => normaliseBps(Array(10_001).fill(1))).to.throw(/cannot pay/);
  });
});
