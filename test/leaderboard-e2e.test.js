/**
 * This test reaches OUTSIDE this repository on purpose — it checks that things
 * which must agree actually do. The contracts repository is also published on
 * its own for audit, and then the siblings are not there.
 *
 * A top-level `require` of a missing sibling throws before mocha can skip
 * anything, and `describe.skip` still RUNS its callback to collect the tests it
 * will mark pending — so neither alone is enough. Bail out of the module
 * instead, which CommonJS allows, and leave a visible skip behind.
 */
const { hasSibling } = require("./helpers/monorepo");
const __needs = ["coordinator/src/db", "coordinator/src/leaderboard", "node-client/src/crypto"];
const __missing = __needs.filter((n) => !hasSibling(n));
if (__missing.length) {
  describe.skip(`${__filename.split("/").pop()} — needs ${__missing.join(", ")}`, () => {
    it("skipped: not present in a contracts-only checkout", () => {});
  });
  return;
}

/**
 * Coordinator -> chain, end to end.
 *
 * Everything else tests one half. This runs a real board through the
 * coordinator's database — publisher-signed entries, ranking, settlement, the
 * published audit file — and then claims the prizes on-chain from the root it
 * produced. If the two halves ever disagree about how a leaf is built, or about
 * who came second, this is the test that says so.
 */
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const nodeCrypto = require("node:crypto");

const { open: openDb } = require("../../coordinator/src/db");
const lb = require("../../coordinator/src/leaderboard");
const { addressFromPrivate, signMessage } = require("../../node-client/src/crypto");

const ARCU = (n) => ethers.parseEther(n.toString());
const HOUR = 3600;
const nowSec = () => Math.floor(Date.now() / 1000);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "au-e2e-"));

describe("leaderboard end to end", () => {
  it("a board settled by the coordinator pays out on-chain, in the right order", async () => {
    const [deployer, admin, operator, guardian, sponsor, p1, p2, p3, p4] =
      await ethers.getSigners();

    // ---- the game's own signing key, which lives on the studio's server -----
    const publisherKey = nodeCrypto.randomBytes(32).toString("hex");
    const publisher = addressFromPrivate(publisherKey);

    const Token = await ethers.getContractFactory("ArcadeUnionToken");
    const token = await Token.deploy(sponsor.address, admin.address);
    const Pool = await ethers.getContractFactory("LeaderboardPrizePool");
    const pool = await Pool.deploy(admin.address);
    await pool.connect(admin).grantRole(await pool.OPERATOR_ROLE(), operator.address);
    await pool.connect(admin).grantRole(await pool.GUARDIAN_ROLE(), guardian.address);

    const boardId = ethers.id("3ullistics:season-1");
    const shareBps = lb.curves.decaying(4, 0.5);        // 53/27/13/7, near enough
    expect(shareBps.reduce((a, b) => a + b, 0)).to.equal(10_000);

    // ---- coordinator side --------------------------------------------------
    const db = openDb(path.join(tmp(), "coord.db"));
    // Two clocks, deliberately kept apart: the coordinator stamps entries from
    // wall-clock time, while the test chain's clock has been pushed far ahead by
    // whatever ran before this. Each side gets a window in its own time.
    const opensAt = nowSec() - HOUR;
    const closesAt = nowSec() + HOUR;
    const chainNow = Number(await time.latest());
    const chainOpens = chainNow - HOUR, chainCloses = chainNow + HOUR;
    lb.createBoard(db, {
      boardId, game: "3ullistics", title: "Season 1",
      publisher, token: await token.getAddress(),
      shareBps, highScoreWins: true, opensAt, closesAt,
    });

    // Scores arrive signed by the studio's server. Deliberately out of order,
    // and p2 submits twice so the "best entry counts" rule is exercised.
    const entries = [
      { signer: p1, score: 4_100 },
      { signer: p2, score: 900 },
      { signer: p3, score: 9_900 },
      { signer: p2, score: 7_300 },     // p2's real best
      { signer: p4, score: 120 },
    ];
    for (const e of entries) {
      const entry = {
        boardId, account: e.signer.address.toLowerCase(), score: String(e.score),
        at: nowSec() - 60, nonce: lb.newNonce(),
      };
      entry.signature = signMessage(lb.scoreMessage(entry), publisherKey);
      expect(lb.submitEntry(db, entry).accepted).to.equal(true);
    }

    // A player trying to sign for themselves gets nowhere.
    const cheatKey = nodeCrypto.randomBytes(32).toString("hex");
    const cheat = { boardId, account: p4.address.toLowerCase(), score: "999999",
                    at: nowSec() - 60, nonce: lb.newNonce() };
    cheat.signature = signMessage(lb.scoreMessage(cheat), cheatKey);
    expect(() => lb.submitEntry(db, cheat)).to.throw(/not signed by this board's publisher/);

    // ---- the board on-chain, funded by a sponsor ---------------------------
    await pool.connect(operator).createBoard(
      boardId, await token.getAddress(), sponsor.address,
      chainOpens, chainCloses, 24 * HOUR, true, shareBps
    );
    await token.connect(sponsor).approve(await pool.getAddress(), ARCU(100_000));
    await pool.connect(sponsor).fund(boardId, ARCU(100_000));

    // ---- close, settle, publish -------------------------------------------
    db.prepare("UPDATE boards SET closes_at = ? WHERE board_id = ?")
      .run(new Date((nowSec() - 10) * 1000).toISOString(), boardId);
    await time.increaseTo(chainCloses + 1);

    const outDir = tmp();
    const settled = lb.settleBoard(db, boardId, { outDir, prizePool: ARCU(100_000) });

    // The coordinator ranked it the way the scores say it should be.
    expect(settled.winners.map((w) => w.account.toLowerCase())).to.deep.equal(
      [p3, p2, p1, p4].map((s) => s.address.toLowerCase())
    );
    expect(settled.winners[1].score).to.equal(7_300n);   // p2's best, not their last

    // Anyone can rebuild it from the published file.
    expect(lb.auditBoard(settled.dataFile).ok).to.equal(true);
    expect(lb.auditSignatures(settled.dataFile).ok).to.equal(true);

    await pool.connect(operator).publishResults(boardId, settled.root, "file://" + settled.dataFile);
    await time.increase(24 * HOUR + 1);

    // ---- winners claim -----------------------------------------------------
    const signers = { [p1.address.toLowerCase()]: p1, [p2.address.toLowerCase()]: p2,
                      [p3.address.toLowerCase()]: p3, [p4.address.toLowerCase()]: p4 };
    let paid = 0n;
    for (const w of settled.winners) {
      const who = signers[w.account.toLowerCase()];
      const before = await token.balanceOf(who.address);
      await pool.connect(who).claim(boardId, w.rank, settled.proofs.get(w.account.toLowerCase()));
      const got = (await token.balanceOf(who.address)) - before;

      // What the chain paid is what the curve says, computed independently here.
      expect(got).to.equal((ARCU(100_000) * BigInt(shareBps[w.rank - 1])) / 10_000n);
      paid += got;
    }

    // Descending order of prize, and the pot is not overspent.
    expect(await token.balanceOf(p3.address)).to.be.greaterThan(await token.balanceOf(p2.address));
    expect(await token.balanceOf(p2.address)).to.be.greaterThan(await token.balanceOf(p1.address));
    expect(await token.balanceOf(p1.address)).to.be.greaterThan(await token.balanceOf(p4.address));
    expect(paid).to.be.lessThanOrEqual(ARCU(100_000));

    // Rounding dust stays behind and is the sponsor's to take back.
    const dust = ARCU(100_000) - paid;
    expect(await token.balanceOf(await pool.getAddress())).to.equal(dust);
  });

  it("a forged ranking is caught by the audit before the dispute window closes", async () => {
    const [deployer, admin, operator, guardian, sponsor, p1, p2] = await ethers.getSigners();
    const publisherKey = nodeCrypto.randomBytes(32).toString("hex");
    const publisher = addressFromPrivate(publisherKey);

    const Token = await ethers.getContractFactory("ArcadeUnionToken");
    const token = await Token.deploy(sponsor.address, admin.address);
    const Pool = await ethers.getContractFactory("LeaderboardPrizePool");
    const pool = await Pool.deploy(admin.address);
    await pool.connect(admin).grantRole(await pool.OPERATOR_ROLE(), operator.address);
    await pool.connect(admin).grantRole(await pool.GUARDIAN_ROLE(), guardian.address);

    const boardId = ethers.id("forged");
    const shareBps = [10_000];
    // The coordinator works off wall-clock time; the chain has its own, already
    // pushed hours ahead by the test before this one. Each side gets its own.
    const opensAt = nowSec() - HOUR, closesAt = nowSec() + HOUR;
    const chainNow = Number(await time.latest());
    const chainOpens = chainNow - HOUR, chainCloses = chainNow + HOUR;

    const db = openDb(path.join(tmp(), "coord.db"));
    lb.createBoard(db, { boardId, game: "g", title: "t", publisher,
      token: await token.getAddress(), shareBps, opensAt, closesAt });

    for (const [who, score] of [[p1, 100], [p2, 900]]) {
      const e = { boardId, account: who.address.toLowerCase(), score: String(score),
                  at: nowSec() - 60, nonce: lb.newNonce() };
      e.signature = signMessage(lb.scoreMessage(e), publisherKey);
      lb.submitEntry(db, e);
    }

    await pool.connect(operator).createBoard(boardId, await token.getAddress(),
      sponsor.address, chainOpens, chainCloses, 24 * HOUR, true, shareBps);
    await token.connect(sponsor).approve(await pool.getAddress(), ARCU(1_000));
    await pool.connect(sponsor).fund(boardId, ARCU(1_000));

    // The operator publishes a root awarding first place to p1, who lost.
    const { buildResults } = require("../engine/leaderboard");
    const forged = buildResults(boardId, [{ account: p1.address, rank: 1 }]);
    await time.increaseTo(chainCloses + 1);
    await pool.connect(operator).publishResults(boardId, forged.root, "file://forged.json");

    // An auditor rebuilds from the real entries and gets a different root.
    const { verifyResults } = require("../engine/leaderboard");
    const audit = verifyResults(boardId, lb.entriesFor(db, boardId), { places: 1 }, forged.root);
    expect(audit.ok, "rebuilding from the real entries must not match the forged root").to.equal(false);
    expect(audit.winners[0].account.toLowerCase()).to.equal(p2.address.toLowerCase());

    // The guardian voids it while nothing is claimable.
    await pool.connect(guardian).cancelResults(boardId);
    await time.increase(24 * HOUR + 1);
    await expect(
      pool.connect(p1).claim(boardId, 1, forged.proofs.get(p1.address.toLowerCase()))
    ).to.be.revertedWithCustomError(pool, "ResultsAreCancelled");

    // And the sponsor's money comes back.
    const before = await token.balanceOf(sponsor.address);
    await pool.connect(sponsor).reclaim(boardId, 30 * 24 * HOUR);
    expect((await token.balanceOf(sponsor.address)) - before).to.equal(ARCU(1_000));
  });
});
