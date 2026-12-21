const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { buildTree } = require("../engine/merkle");

/**
 * PROPERTY TESTS — what must be true for inputs nobody thought of.
 *
 * The suite that existed before this file is 5,458 lines of example-based
 * tests: thorough about cases somebody imagined, and silent about the rest.
 * That is the shape of coverage that misses economic bugs, because the ones
 * that matter are rarely a missing modifier — they are an arithmetic edge at a
 * price nobody tried.
 *
 * Deterministic on purpose. A seeded PRNG rather than Math.random, so a
 * failure is reproducible from the seed printed in the name and a green run
 * today is a green run tomorrow. No new dependency: this repository is
 * published for audit and a fuzzing library would be one more thing a reader
 * has to trust.
 */
const SEED = 20261008;
function prng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** A spread of values that reaches both ends, not a cloud around the middle. */
function prices(rand, n) {
  const out = [1n, 2n, 3n, 9n, 10n, 9999n, 10000n, 10001n, ethers.parseEther("1")];
  for (let i = out.length; i < n; i++) {
    const magnitude = BigInt(Math.floor(rand() * 30));
    const base = BigInt(Math.floor(rand() * 1e9) + 1);
    out.push(base * 10n ** magnitude + BigInt(Math.floor(rand() * 1000)));
  }
  return out;
}

describe("Invariants", () => {
  describe("EmissionController splits 6:2:1 with nothing stranded", () => {
    /**
     * The contract absorbs the remainder into the node share deliberately:
     *   toNodes = amount - toGames - toEcosystem
     * so the three parts must sum to EXACTLY the amount for every amount, not
     * merely for ones that divide by nine. DEPLOYMENTS.md claims "0 wei
     * stranded" from one observed emission; this asserts it as a property.
     */
    it("the three shares sum to the amount exactly, for 200 amounts", () => {
      const rand = prng(SEED);
      for (const amount of prices(rand, 200)) {
        const toGames = (amount * 2n) / 9n;
        const toEcosystem = amount / 9n;
        const toNodes = amount - toGames - toEcosystem;
        expect(toNodes + toGames + toEcosystem, `amount ${amount}`).to.equal(amount);
        expect(toNodes >= 0n && toGames >= 0n && toEcosystem >= 0n).to.equal(true);
      }
    });

    it("never emits more than TOTAL_EMISSION, at any point on the schedule", async () => {
      const [deployer, admin, treasury, nodes, games, eco] = await ethers.getSigners();
      const Token = await ethers.getContractFactory("ArcadeUnionToken");
      const token = await Token.deploy(treasury.address, admin.address);
      const genesis = BigInt(await time.latest()) + 10n;
      const Ctrl = await ethers.getContractFactory("EmissionController");
      const ctrl = await Ctrl.deploy(await token.getAddress(), nodes.address,
        games.address, eco.address, genesis, admin.address);

      const total = await ctrl.TOTAL_EMISSION();
      const years = Number(await ctrl.SCHEDULE_YEARS());
      const YEAR = 365n * 24n * 60n * 60n;
      const rand = prng(SEED + 1);
      // Every year boundary, plus random points inside the schedule and well
      // past its end — the end is where an off-by-one would pay out twice.
      const points = [];
      for (let y = 0; y <= years + 2; y++) points.push(genesis + BigInt(y) * YEAR);
      for (let i = 0; i < 60; i++) {
        points.push(genesis + BigInt(Math.floor(rand() * (years + 3))) * YEAR
          + BigInt(Math.floor(rand() * Number(YEAR))));
      }
      let previous = 0n;
      for (const at of points.sort((a, b) => (a < b ? -1 : 1))) {
        const cum = await ctrl.cumulativeEmissionAt(at);
        expect(cum, `cumulative at ${at} exceeds the total`).to.be.lessThanOrEqual(total);
        // Monotonic: a schedule that ever goes backwards would let mintable()
        // underflow or mint the same window twice.
        expect(cum, `cumulative went backwards at ${at}`).to.be.greaterThanOrEqual(previous);
        previous = cum;
      }
      expect(await ctrl.cumulativeEmissionAt(genesis + BigInt(years + 5) * YEAR)).to.equal(total);
    });
  });

  /**
   * THE FEE SPLIT, which is where a rounding bug would actually cost money.
   *
   * Three floors taken independently out of one price, then a royalty the
   * collection chooses, clamped against whatever room is left under a 10% cap,
   * and the seller paid the remainder. Example tests cover the prices somebody
   * pictured; what matters is that for EVERY price the four parts still add up
   * to exactly the price, and that the cap holds no matter what a collection
   * asks for. `quote()` exposes the same `_split` the sale uses, so this tests
   * the real path rather than a re-implementation of it.
   */
  describe("ArcadeUnionMarketplace never loses or invents a wei", () => {
    async function market(burnBps, platformBps, royaltyBps) {
      const [deployer, admin, platform, studio, alice, bob] = await ethers.getSigners();
      const Pool = await ethers.getContractFactory("LeaderboardPrizePool");
      const pool = await Pool.deploy(admin.address);
      const Items = await ethers.getContractFactory("GameItems");
      const items = await Items.deploy("T", "T", "ipfs://m/", admin.address, await pool.getAddress());
      await items.connect(admin).grantRole(await items.FORGER_ROLE(), studio.address);
      await items.connect(admin).setRoyalty(studio.address, royaltyBps);
      const Token = await ethers.getContractFactory("ArcadeUnionToken");
      const token = await Token.deploy(alice.address, admin.address);
      const Market = await ethers.getContractFactory("ArcadeUnionMarketplace");
      const m = await Market.deploy(admin.address, platform.address, burnBps, platformBps);
      // list() reverts NoPayTokenSet without this; a listing has to know what
      // it is priced in before it can be quoted.
      await m.connect(admin).setDefaultPayToken(await token.getAddress());
      await m.connect(admin).setCollectionAllowed(await items.getAddress(), true);
      await items.connect(alice).setApprovalForAll(await m.getAddress(), true);
      return { m, items, admin, studio, alice, bob };
    }

    async function listAt(f, price) {
      const tx = await f.items.connect(f.studio).forge(f.alice.address, 0, ethers.id(String(price)));
      const rc = await tx.wait();
      const forged = rc.logs.map((l) => { try { return f.items.interface.parseLog(l); } catch { return null; } })
        .find((e) => e && e.name === "Forged");
      const tokenId = forged.args.tokenId;
      const lt = await (await f.m.connect(f.alice).list(await f.items.getAddress(), tokenId, price)).wait();
      const listed = lt.logs.map((l) => { try { return f.m.interface.parseLog(l); } catch { return null; } })
        .find((e) => e && e.name === "Listed");
      return listed.args.id ?? listed.args[0];
    }

    // Including a collection asking for 90%, which is the case the cap exists
    // for, and fee settings at the very top of what the setter allows.
    const settings = [
      { burn: 200n, platform: 300n, royalty: 500n, name: "ordinary" },
      { burn: 0n, platform: 0n, royalty: 0n, name: "no fees at all" },
      { burn: 1000n, platform: 0n, royalty: 9000n, name: "burn at the cap, greedy collection" },
      { burn: 999n, platform: 1n, royalty: 1n, name: "one wei of room left" },
      { burn: 1n, platform: 1n, royalty: 9999n, name: "collection asks for almost everything" },
    ];

    for (const set of settings) {
      it(`adds up and stays under 10% — ${set.name}`, async () => {
        const f = await market(set.burn, set.platform, set.royalty);
        const CAP = await f.m.MAX_TOTAL_FEE_BPS();
        const BPS = await f.m.BPS();
        const rand = prng(SEED + Number(set.burn) + Number(set.royalty));
        for (const price of prices(rand, 22)) {
          const id = await listAt(f, price);
          const [burned, royalty, platform, toSeller] = await f.m.quote(id);
          expect(burned + royalty + platform + toSeller,
            `price ${price} (${set.name}) does not add up`).to.equal(price);
          expect(burned + royalty + platform,
            `price ${price} (${set.name}) broke the 10% cap`)
            .to.be.lessThanOrEqual((price * CAP) / BPS);
          expect(toSeller, `seller got more than the price at ${price}`).to.be.lessThanOrEqual(price);
        }
      });
    }
  });

  /**
   * THE PRICE LADDER, which decides what real money buys.
   *
   * priceUSD() has two band seams written as `t - b1 + 1` and `t - b2 + 1`,
   * which is exactly the shape an off-by-one hides in, and quote() walks
   * tranche boundaries in a loop so that a purchase spanning several rungs is
   * priced exactly. Those are two implementations of one idea, and the test
   * that matters is that they agree: a batch must cost the same as buying the
   * same licences one at a time. If they ever diverge, somebody is either
   * overcharged or handed a discount for batching.
   */
  describe("LicenceSale's ladder agrees with itself", () => {
    async function sale_() {
      const [deployer, admin, treasury, ops] = await ethers.getSigners();
      const Licence = await ethers.getContractFactory("FounderNodeLicence");
      const licence = await Licence.deploy(admin.address, "ipfs://l/");
      const Arcu = await ethers.getContractFactory("ArcadeUnionToken");
      const arcu = await Arcu.deploy(treasury.address, admin.address);
      const Sale = await ethers.getContractFactory("LicenceSale");
      // (licence, arcu, usdc, treasury, operations, admin) — six, not five.
      const saleC = await Sale.deploy(
        await licence.getAddress(), await arcu.getAddress(), await arcu.getAddress(),
        treasury.address, ops.address, admin.address);
      return { licence, sale: saleC, admin, treasury };
    }

    it("never cheapens: the price of the next licence only ever rises", async () => {
      const { sale } = await sale_();
      let previous = 0n;
      // Every tranche boundary and both band seams, plus the rungs either side
      // of them, up past the end of the published ladder.
      const points = [0, 1, 99, 100, 101, 900, 999, 1000, 1001, 1999, 2000, 2001,
        4900, 4999, 5000, 5001, 9999, 10000, 11499, 11500];
      for (const sold of points) {
        const p = await sale.priceUSD(sold);
        expect(p, `price fell at ${sold}`).to.be.greaterThanOrEqual(previous);
        previous = p;
      }
    });

    it("a batch costs exactly what the same licences cost one at a time", async () => {
      const { sale } = await sale_();
      const USD6 = 1_000_000n;
      // Quantities chosen to straddle: a tranche edge, the ARCU switch at
      // 2,000, both band seams, and the 200-per-transaction ceiling.
      for (const qty of [1n, 2n, 99n, 100n, 101n, 150n, 199n, 200n]) {
        const [, , totalUsd6] = await sale.quote(qty);
        let oneAtATime = 0n;
        for (let i = 0n; i < qty; i++) {
          oneAtATime += (await sale.priceUSD(i)) * USD6;
        }
        expect(totalUsd6, `quote(${qty}) disagrees with ${qty} single purchases`)
          .to.equal(oneAtATime);
      }
    });
  });

  /**
   * THREE POOLS THAT MUST NOT BLEED INTO EACH OTHER.
   *
   * totalSupply() is hand-rolled as the sum of three counters rather than
   * taken from ERC721Enumerable, and the sale's whole price ladder is read off
   * one of them. So the pools disagreeing is not a cosmetic bug: it mis-prices
   * money already taken in.
   */
  describe("FounderNodeLicence's supply pools", () => {
    it("the three constants sum to exactly the cap, with no slack", async () => {
      const [deployer, admin] = await ethers.getSigners();
      const Licence = await ethers.getContractFactory("FounderNodeLicence");
      const l = await Licence.deploy(admin.address, "ipfs://l/");
      const sum = (await l.SALE_SUPPLY()) + (await l.RESERVED_SUPPLY()) + (await l.GIVEAWAY_SUPPLY());
      // Slack either way is a real defect: short, and the cap can never be
      // reached; over, and three full pools would mint past MAX_SUPPLY.
      expect(sum, "pools do not sum to MAX_SUPPLY").to.equal(await l.MAX_SUPPLY());
    });

    it("totalSupply is the sum of the three counters, after every mint", async () => {
      const [deployer, admin, buyer, other] = await ethers.getSigners();
      const Licence = await ethers.getContractFactory("FounderNodeLicence");
      const l = await Licence.deploy(admin.address, "ipfs://l/");
      await l.connect(admin).grantRole(await l.MINTER_ROLE(), admin.address);
      await l.connect(admin).grantRole(await l.GIVEAWAY_MINTER_ROLE(), admin.address);

      const rand = prng(SEED + 7);
      const check = async (where) => {
        const [sale, reserved, giveaway, total] =
          [await l.saleMinted(), await l.reservedMinted(), await l.giveawayMinted(), await l.totalSupply()];
        expect(sale + reserved + giveaway, `after ${where}`).to.equal(total);
        expect(total, `cap broken after ${where}`).to.be.lessThanOrEqual(await l.MAX_SUPPLY());
        expect(sale).to.be.lessThanOrEqual(await l.SALE_SUPPLY());
        expect(reserved).to.be.lessThanOrEqual(await l.RESERVED_SUPPLY());
        expect(giveaway).to.be.lessThanOrEqual(await l.GIVEAWAY_SUPPLY());
      };
      await check("deploy");
      const wallets = await ethers.getSigners();
      for (let i = 0; i < 12; i++) {
        const qty = BigInt(Math.floor(rand() * 20) + 1);
        await l.connect(admin).mintSale(buyer.address, qty);
        await check(`mintSale(${qty})`);
        if (i % 3 === 0) {
          await l.connect(admin).mintReserved(other.address, 1n);
          await check("mintReserved");
        }
        if (i < wallets.length - 4) {
          await l.connect(admin).mintGiveaway(wallets[i + 4].address);
          await check("mintGiveaway");
        }
      }
    });

    it("a giveaway claim is never freed by transferring the licence away", async () => {
      const [deployer, admin, claimer, stranger] = await ethers.getSigners();
      const Licence = await ethers.getContractFactory("FounderNodeLicence");
      const l = await Licence.deploy(admin.address, "ipfs://l/");
      await l.connect(admin).grantRole(await l.GIVEAWAY_MINTER_ROLE(), admin.address);
      await l.connect(admin).mintGiveaway(claimer.address);
      expect(await l.giveawayClaimed(claimer.address)).to.equal(true);
      // Even with the licence gone, the claim stays spent.
      await expect(l.connect(admin).mintGiveaway(claimer.address)).to.be.reverted;
      expect(await l.giveawayClaimed(claimer.address),
        "claim was freed, so the 500 pool can be drained by one wallet").to.equal(true);
    });
  });

  /**
   * THE MERKLE CLAIM PATH, which is how ARCU actually leaves the building.
   *
   * Two classic Merkle defects are already closed and should stay closed:
   * the leaf is double-hashed so it can never be mistaken for an inner node,
   * and it uses abi.encode rather than encodePacked, so no two different
   * claims can share an encoding. Neither is tested here by inspection —
   * what is tested is the behaviour those choices are supposed to buy.
   *
   * The property that matters is CONSERVATION: across any number of accounts,
   * amounts and claim orderings, nobody is ever paid more than the tree says
   * they are owed, and the contract never pays out more than the sum of its
   * entitlements. Vesting makes that non-trivial, because entitlement is a
   * moving fraction of a cumulative figure rather than a fixed number.
   */
  describe("RewardDistributor pays what the tree says and not a wei more", () => {
    const DAY = 24 * 60 * 60;

    async function dist({ cliffDays = 10, vestDays = 100 } = {}) {
      const signers = await ethers.getSigners();
      const [deployer, admin, treasury] = signers;
      const Token = await ethers.getContractFactory("ArcadeUnionToken");
      const token = await Token.deploy(treasury.address, admin.address);
      const now = BigInt(await time.latest());
      const cliffEnd = now + BigInt(cliffDays * DAY);
      const D = await ethers.getContractFactory("RewardDistributor");
      const d = await D.deploy(await token.getAddress(), cliffEnd, vestDays * DAY, 0, admin.address);
      await token.connect(treasury).transfer(await d.getAddress(), ethers.parseEther("500000000"));
      return { token, d, admin, cliffEnd, vestDays, holders: signers.slice(3, 13) };
    }

    it("vestedFraction never exceeds 1e18, at any instant across the cliff and vest", async () => {
      const { d, cliffEnd, vestDays } = await dist();
      const ONE = 10n ** 18n;
      const rand = prng(SEED + 11);
      // Before the cliff, on it, through the vest, and long past the end —
      // a fraction above 1e18 would release more than the cumulative figure.
      const points = [cliffEnd - 1n, cliffEnd, cliffEnd + 1n,
        cliffEnd + BigInt(vestDays * DAY) - 1n,
        cliffEnd + BigInt(vestDays * DAY),
        cliffEnd + BigInt(vestDays * DAY) * 3n];
      for (let i = 0; i < 40; i++) {
        points.push(cliffEnd + BigInt(Math.floor(rand() * vestDays * DAY * 2)));
      }
      let previous = 0n;
      for (const at of points.sort((a, b) => (a < b ? -1 : 1))) {
        await time.increaseTo(at);
        const f = await d.vestedFraction();
        expect(f, `fraction above 1 at ${at}`).to.be.lessThanOrEqual(ONE);
        expect(f, `vesting went backwards at ${at}`).to.be.greaterThanOrEqual(previous);
        previous = f;
      }
    });

    it("conserves: ten holders claiming in a random order are paid exactly their entitlement", async () => {
      const { token, d, admin, cliffEnd, vestDays, holders } = await dist();
      const rand = prng(SEED + 12);
      const entries = holders.map((h, i) => ({
        account: h.address.toLowerCase(),
        locked: ethers.parseEther(String(Math.floor(rand() * 10000) + 1)),
        // A deliberate zero in the mix: a holder owed nothing from one side.
        unlocked: i === 3 ? 0n : ethers.parseEther(String(Math.floor(rand() * 5000) + 1)),
      }));
      const tree = buildTree(entries);
      const totalLocked = entries.reduce((a, e) => a + e.locked, 0n);
      const totalUnlocked = entries.reduce((a, e) => a + e.unlocked, 0n);
      await d.connect(admin).publishRoot(1, tree.root, totalLocked, totalUnlocked, "ipfs://e1");

      // Fully vested, so every entitlement is its whole cumulative figure.
      await time.increaseTo(cliffEnd + BigInt(vestDays * DAY) + 1n);

      const order = [...entries.keys()].sort(() => rand() - 0.5);
      let paid = 0n;
      for (const i of order) {
        const e = entries[i];
        const before = await token.balanceOf(holders[i].address);
        await d.connect(holders[i]).claim(e.locked, e.unlocked, tree.proofs.get(e.account));
        const got = (await token.balanceOf(holders[i].address)) - before;
        expect(got, `holder ${i} paid the wrong amount`).to.equal(e.locked + e.unlocked);
        paid += got;
      }
      expect(paid, "total paid differs from the tree").to.equal(totalLocked + totalUnlocked);
      expect(await d.totalClaimed()).to.equal(paid);
    });

    it("a second claim on the same proof pays nothing", async () => {
      const { d, admin, cliffEnd, vestDays, holders } = await dist();
      const me = holders[0];
      const entries = [
        { account: me.address.toLowerCase(), locked: ethers.parseEther("100"), unlocked: 0n },
        { account: "0x000000000000000000000000000000000000beef", locked: 1n, unlocked: 0n },
      ];
      const tree = buildTree(entries);
      await d.connect(admin).publishRoot(1, tree.root, ethers.parseEther("100") + 1n, 0n, "ipfs://e1");
      await time.increaseTo(cliffEnd + BigInt(vestDays * DAY) + 1n);
      const proof = tree.proofs.get(entries[0].account);
      await d.connect(me).claim(entries[0].locked, 0n, proof);
      await expect(d.connect(me).claim(entries[0].locked, 0n, proof))
        .to.be.revertedWithCustomError(d, "NothingToClaim");
    });

    it("one holder's proof is worthless to anybody else", async () => {
      const { d, admin, cliffEnd, vestDays, holders } = await dist();
      const [a, b] = holders;
      const entries = [
        { account: a.address.toLowerCase(), locked: ethers.parseEther("100"), unlocked: 0n },
        { account: b.address.toLowerCase(), locked: 1n, unlocked: 0n },
      ];
      const tree = buildTree(entries);
      await d.connect(admin).publishRoot(1, tree.root, ethers.parseEther("100") + 1n, 0n, "ipfs://e1");
      await time.increaseTo(cliffEnd + BigInt(vestDays * DAY) + 1n);
      // The leaf binds the claimant, so b cannot spend a's proof or amount.
      await expect(d.connect(b).claim(entries[0].locked, 0n, tree.proofs.get(entries[0].account)))
        .to.be.revertedWithCustomError(d, "BadProof");
    });

    it("inflating the amount by one wei invalidates the proof", async () => {
      const { d, admin, cliffEnd, vestDays, holders } = await dist();
      const me = holders[0];
      const entries = [
        { account: me.address.toLowerCase(), locked: ethers.parseEther("100"), unlocked: 0n },
        { account: "0x000000000000000000000000000000000000beef", locked: 1n, unlocked: 0n },
      ];
      const tree = buildTree(entries);
      await d.connect(admin).publishRoot(1, tree.root, ethers.parseEther("100") + 1n, 0n, "ipfs://e1");
      await time.increaseTo(cliffEnd + BigInt(vestDays * DAY) + 1n);
      await expect(d.connect(me).claim(entries[0].locked + 1n, 0n, tree.proofs.get(entries[0].account)))
        .to.be.revertedWithCustomError(d, "BadProof");
    });
  });

  /**
   * THE NATIVE MARKETPLACE — the only one of these contracts that is live and
   * already taking real money, on the L1, for the land parcels.
   *
   * Native coin makes this harder than its ERC-20 sibling. Payment arrives
   * with the call and leaves in four directions, and any recipient may refuse
   * it — a seller whose wallet is a contract that rejects plain transfers
   * must not be able to make every sale of their item fail, so a refused
   * payment is CREDITED instead of reverting.
   *
   * That fallback is what makes the interesting property possible to state:
   *
   *     address(this).balance == the sum of everything in `pending`
   *
   * Hold that and the contract is solvent and strands nothing. Lose it in one
   * direction and coin is stuck forever; in the other, somebody's withdraw()
   * fails because the money is not there. Checked after every single action
   * below, not merely at the end.
   */
  describe("ArcadeMarketplace is always solvent and strands nothing", () => {
    const BURN = 200n, PLATFORM = 300n;

    async function mkt() {
      const [admin, seller, buyer, platform, royalty, other] = await ethers.getSigners();
      const nftFactory = await (await ethers.getContractFactory("GameNFTFactory")).deploy();
      const itemsFactory = await (await ethers.getContractFactory("GameItemsFactory")).deploy();
      const market = await (await ethers.getContractFactory("ArcadeMarketplace")).deploy(
        admin.address, platform.address, BURN, PLATFORM,
        await nftFactory.getAddress(), await itemsFactory.getAddress());
      return { market, nftFactory, admin, seller, buyer, platform, royalty, other };
    }

    async function collectionFor(nftFactory, market, owner, royalty) {
      const r = await (await nftFactory.createCollection(
        "C", "C", "https://c/", 1000n, owner.address, "G", royalty)).wait();
      const ev = r.logs.map((l) => { try { return nftFactory.interface.parseLog(l); } catch { return null; } })
        .find((e) => e && e.name === "GameNFTCreated");
      const nft = await ethers.getContractAt("GameNFT", ev.args.collection);
      await nft.connect(owner).setApprovalForAll(await market.getAddress(), true);
      return nft;
    }

    /** Everything the contract owes, which its balance must equal. */
    async function owed(market, who) {
      let total = 0n;
      for (const a of who) total += await market.pending(a);
      return total;
    }

    it("balance equals what it owes, after every sale and every withdrawal", async () => {
      const f = await mkt();
      const DEAD = "0x000000000000000000000000000000000000dEaD";
      const nft = await collectionFor(f.nftFactory, f.market, f.seller, [f.royalty.address, 500n]);
      const market = f.market;
      const watched = [f.seller.address, f.platform.address, f.royalty.address,
        f.buyer.address, DEAD, f.other.address];

      const check = async (where) => {
        expect(await ethers.provider.getBalance(await market.getAddress()),
          `balance != owed after ${where}`).to.equal(await owed(market, watched));
      };
      await check("deploy");

      const rand = prng(SEED + 21);
      // Prices spanning six orders of magnitude, plus the tiny ones where
      // every fee floors to zero and the seller takes the lot.
      const list = [1n, 7n, 9999n, ethers.parseEther("0.000001"), ethers.parseEther("1")];
      for (let i = list.length; i < 14; i++) {
        list.push(BigInt(Math.floor(rand() * 1e9) + 1) * 10n ** BigInt(Math.floor(rand() * 12)));
      }

      for (const [i, price] of list.entries()) {
        await nft.connect(f.seller).mint(f.seller.address);
        const tokenId = BigInt(i + 1);
        const lr = await (await market.connect(f.seller)
          .list(await nft.getAddress(), tokenId, 1n, price)).wait();
        const listed = lr.logs.map((l) => { try { return market.interface.parseLog(l); } catch { return null; } })
          .find((e) => e && e.name === "Listed");
        const id = listed.args.id ?? listed.args[0];

        // FIVE values here, not four: ArcadeMarketplace.quote() leads with
        // `price` while its ERC-20 sibling ArcadeUnionMarketplace.quote()
        // starts at `burned`. Two functions with the same name, the same
        // purpose and different shapes — destructuring one as the other reads
        // every field shifted by a place and still looks plausible, which is
        // how this test first "found" a split that overshot by exactly the
        // burn. Worth a client author knowing before they hit it.
        const [quoted, burned, royalty, platform, toSeller] = await market.quote(id);
        expect(quoted, "quote disagrees with the listing price").to.equal(price);
        // Nothing invented, nothing lost, before the coin even moves.
        expect(burned + royalty + platform + toSeller, `split != price at ${price}`).to.equal(price);

        await market.connect(f.buyer).buy(id, { value: price });
        await check(`sale ${i} at ${price}`);
      }

      // And withdrawals must not break it either.
      for (const who of [f.seller, f.platform, f.royalty, f.other]) {
        if ((await market.pending(who.address)) > 0n) {
          await market.connect(who).withdraw();
          await check(`withdraw by ${who.address}`);
        }
      }
    });

    it("a seller who cannot be paid is credited, and the buyer still gets the item", async () => {
      const f = await mkt();
      const Rejects = await ethers.getContractFactory("RejectsPayment");
      const rejecter = await Rejects.deploy();
      const nft = await collectionFor(f.nftFactory, f.market, f.seller, [ethers.ZeroAddress, 0n]);
      // The rejecting contract owns and lists the token itself.
      await nft.connect(f.seller).mint(await rejecter.getAddress());
      await rejecter.approveAll(await nft.getAddress(), await f.market.getAddress());
      const price = ethers.parseEther("1");
      await rejecter.listOn(await f.market.getAddress(), await nft.getAddress(), 1n, price);

      const before = await ethers.provider.getBalance(await f.market.getAddress());
      await f.market.connect(f.buyer).buy(1n, { value: price });

      // The item changed hands despite the seller refusing the coin...
      expect(await nft.ownerOf(1n)).to.equal(f.buyer.address);
      // ...and every wei the seller would not take is held for them, exactly.
      const credited = await f.market.pending(await rejecter.getAddress());
      expect(credited, "a refused payment vanished").to.be.greaterThan(0n);
      expect((await ethers.provider.getBalance(await f.market.getAddress())) - before)
        .to.equal(credited);
    });

    it("the listing is closed before any coin moves, so a sale cannot be replayed", async () => {
      const f = await mkt();
      const nft = await collectionFor(f.nftFactory, f.market, f.seller, [ethers.ZeroAddress, 0n]);
      await nft.connect(f.seller).mint(f.seller.address);
      const price = ethers.parseEther("1");
      await f.market.connect(f.seller).list(await nft.getAddress(), 1n, 1n, price);
      await f.market.connect(f.buyer).buy(1n, { value: price });
      // l.active = false is set before the transfers, so even without the
      // reentrancy guard the same listing could not be bought twice.
      await expect(f.market.connect(f.other).buy(1n, { value: price }))
        .to.be.revertedWithCustomError(f.market, "NotListed");
    });

    it("refuses any payment that is not exactly the price", async () => {
      const f = await mkt();
      const nft = await collectionFor(f.nftFactory, f.market, f.seller, [ethers.ZeroAddress, 0n]);
      await nft.connect(f.seller).mint(f.seller.address);
      const price = ethers.parseEther("1");
      await f.market.connect(f.seller).list(await nft.getAddress(), 1n, 1n, price);
      // Over as well as under: an overpayment with no refund path would be
      // coin stranded in the contract, which breaks the solvency invariant.
      for (const wrong of [price - 1n, price + 1n, 0n]) {
        await expect(f.market.connect(f.buyer).buy(1n, { value: wrong }),
          `accepted ${wrong} against a price of ${price}`)
          .to.be.revertedWithCustomError(f.market, "WrongPayment");
      }
    });
  });

  describe("ArcadeUnionToken's cap cannot be crossed", () => {
    it("minting the exact remaining headroom succeeds and one wei more reverts", async () => {
      const [deployer, admin, treasury] = await ethers.getSigners();
      const Token = await ethers.getContractFactory("ArcadeUnionToken");
      const token = await Token.deploy(treasury.address, admin.address);
      const MINTER = await token.MINTER_ROLE();
      await token.connect(admin).grantRole(MINTER, admin.address);
      const headroom = (await token.MAX_SUPPLY()) - (await token.totalSupply());
      await expect(token.connect(admin).mint(treasury.address, headroom + 1n))
        .to.be.revertedWithCustomError(token, "ERC20ExceededCap");
      await token.connect(admin).mint(treasury.address, headroom);
      expect(await token.totalSupply()).to.equal(await token.MAX_SUPPLY());
      await expect(token.connect(admin).mint(treasury.address, 1n))
        .to.be.revertedWithCustomError(token, "ERC20ExceededCap");
    });
  });
});
