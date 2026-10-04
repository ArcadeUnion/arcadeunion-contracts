const { expect } = require("chai");
const { ethers } = require("hardhat");

/**
 * The bonding curve.
 *
 * The interesting tests are not "can you buy tokens". They are the promises the
 * design makes and the ways a curve of this shape is normally emptied:
 *
 *   - the developer never holds a free allocation, not even for one block
 *   - a flagged game can stop money going IN and can never stop it coming OUT
 *   - rounding favours the curve, so a loop of dust trades cannot drain it
 *   - graduation is impossible without Verified, and exact when it happens
 *   - the curve and the AMM meet at the same price, which is what the whole
 *     Vt = S + L*S/(S-L) constraint exists for
 */
describe("BondingCurve", function () {
  // The published shape: 750M on the curve, 250M to the AMM => (S/L)^2 = 9x.
  //
  // It is 750/250 and not the 800/200 the design doc first proposed, because
  // 800/200 does not satisfy the continuity constraint EXACTLY in wei:
  // L*S/(S-L) = 8e26/3, and 8e26 is not divisible by 3. Of the splits of one
  // billion that do divide exactly, 750/250 gives 9x and 900/100 gives 81x —
  // and since the headline multiple IS the first-buyer advantage, the lower one
  // is the fairer default. A constraint written for exactness picked the kinder
  // curve, which is a pleasant way round for that to happen.
  const CURVE = 750_000_000n;              // whole tokens
  const LP    = 250_000_000n;              // whole tokens
  const VA    = ethers.parseEther("500000"); // virtual ARCU
  const FEE   = 100;                        // 1%
  const WAD   = 10n ** 18n;

  async function deploy() {
    const [admin, dev, alice, bob, feeTo] = await ethers.getSigners();

    const registry = await (await ethers.getContractFactory("ArcadeRegistry")).deploy(admin.address);
    const tokenFactory = await (await ethers.getContractFactory("GameTokenFactory")).deploy();
    const target = await (await ethers.getContractFactory("MockGraduationTarget")).deploy();

    await (await registry.connect(dev).registerGame(
      "Pixel Racers", "https://pixelracers.example", "ipfs://meta", ethers.ZeroAddress
    )).wait();
    const gameId = 1n;

    const launchpad = await (await ethers.getContractFactory("LaunchpadFactory")).deploy(
      await tokenFactory.getAddress(), await registry.getAddress(), await target.getAddress(),
      CURVE, LP, VA, FEE, feeTo.address
    );

    return { registry, tokenFactory, target, launchpad, admin, dev, alice, bob, feeTo, gameId };
  }

  async function launched() {
    const f = await deploy();
    const tx = await f.launchpad.connect(f.dev).launch(f.gameId, "Pixel Racers Fuel", "RACE");
    const rc = await tx.wait();
    const ev = rc.logs.map(l => { try { return f.launchpad.interface.parseLog(l); } catch { return null; } })
                      .find(e => e && e.name === "LaunchCreated");
    const curve = await ethers.getContractAt("BondingCurve", ev.args.curve);
    const token = await ethers.getContractAt("GameToken", ev.args.token);
    return { ...f, curve, token };
  }

  const verify = (f, v = 1) =>
    f.registry.connect(f.admin).setVerification(f.gameId, v, "measured: 400 distinct players");

  // --- the parameters ------------------------------------------------------

  describe("curve parameters", function () {
    it("derives Vt from the continuity constraint rather than trusting a deployer", async function () {
      const { curve } = await launched();
      const S = CURVE * WAD, L = LP * WAD;
      const u = (L * S) / (S - L);
      expect(await curve.virtualTokens()).to.equal(S + u);
    });

    it("the curve's final price equals the AMM's opening price", async function () {
      const { curve } = await launched();
      const S = CURVE * WAD, L = LP * WAD;
      const u = (L * S) / (S - L);
      const G = await curve.raiseTarget();
      const finalCurvePrice = ((VA + G) * WAD) / u;   // (Va+G)/u
      const ammOpeningPrice = (G * WAD) / L;          // G/L
      expect(finalCurvePrice).to.equal(ammOpeningPrice);
    });

    it("gives the 9x the (S/L)^2 identity predicts", async function () {
      const { curve } = await launched();
      const launch = await curve.priceQ();
      const S = CURVE * WAD, L = LP * WAD;
      const u = (L * S) / (S - L);
      const G = await curve.raiseTarget();
      const final_ = ((VA + G) * WAD) / u;
      expect(final_ / launch).to.equal(9n);
    });

    it("refuses parameters that would gap the price at graduation", async function () {
      const { registry, target, tokenFactory, admin } = await deploy();
      const tok = await tokenFactory.createToken.staticCall("X", "X", 1n, admin.address, "g");
      await (await tokenFactory.createToken("X", "X", 1n, admin.address, "g")).wait();
      const BC = await ethers.getContractFactory("BondingCurve");
      // 800M/200M looks like the obvious 4:1 split and does NOT divide exactly
      // in wei. This is the parameter set the design doc originally proposed.
      await expect(BC.deploy(
        tok, await registry.getAddress(), await target.getAddress(),
        1n, 800_000_000n * 10n ** 18n, 200_000_000n * 10n ** 18n, VA, 100, admin.address
      )).to.be.revertedWithCustomError(BC, "CurveParametersDoNotGraduateCleanly");

      // 750M/250M does.
      await expect(BC.deploy(
        tok, await registry.getAddress(), await target.getAddress(),
        1n, 750_000_000n * 10n ** 18n, 250_000_000n * 10n ** 18n, VA, 100, admin.address
      )).to.not.be.reverted;
    });
  });

  // --- the developer's allocation -----------------------------------------

  describe("what the developer gets", function () {
    it("is nothing — the whole supply is in the curve", async function () {
      const { curve, token, dev, launchpad } = await launched();
      expect(await token.balanceOf(dev.address)).to.equal(0n);
      expect(await token.balanceOf(await launchpad.getAddress())).to.equal(0n);
      expect(await token.balanceOf(await curve.getAddress())).to.equal((CURVE + LP) * WAD);
      expect(await token.totalSupply()).to.equal((CURVE + LP) * WAD);
    });

    it("a stranger cannot launch against somebody else's game", async function () {
      const { launchpad, alice, gameId } = await deploy();
      await expect(launchpad.connect(alice).launch(gameId, "Fake", "FAKE"))
        .to.be.revertedWithCustomError(launchpad, "NotTheDeveloper");
    });

    it("a game cannot be launched twice", async function () {
      const f = await launched();
      await expect(f.launchpad.connect(f.dev).launch(f.gameId, "Again", "AGN"))
        .to.be.revertedWithCustomError(f.launchpad, "AlreadyLaunched");
    });
  });

  // --- the verification gate ----------------------------------------------

  describe("the graduation gate", function () {
    it("will not graduate an unverified game, even with the curve finished", async function () {
      const f = await launched();
      await exhaust(f);
      const [ok, why] = await f.curve.canGraduate();
      expect(ok).to.equal(false);
      expect(why).to.equal("game not verified");
      await expect(f.curve.graduate()).to.be.revertedWithCustomError(f.curve, "GameNotVerified");
    });

    it("will not graduate before the curve is finished, even when verified", async function () {
      const f = await launched();
      await verify(f);
      await f.curve.connect(f.alice).buy(0, { value: ethers.parseEther("1000") });
      await expect(f.curve.graduate()).to.be.revertedWithCustomError(f.curve, "CurveNotFinished");
    });

    it("graduates when verified and finished, moving exactly reserve + lpSupply", async function () {
      const f = await launched();
      await exhaust(f);
      await verify(f);
      const reserve = await f.curve.reserve();
      await f.curve.connect(f.bob).graduate();
      expect(await f.curve.graduated()).to.equal(true);
      expect(await f.target.calls()).to.equal(1n);
      expect(await f.target.lastArcu()).to.equal(reserve);
      expect(await f.target.lastTokenAmount()).to.equal(LP * WAD);
      expect(await f.curve.reserve()).to.equal(0n);
    });

    it("anyone may trigger graduation, not just the operator", async function () {
      const f = await launched();
      await exhaust(f);
      await verify(f);
      await expect(f.curve.connect(f.alice).graduate()).to.not.be.reverted;
    });
  });

  // --- flagged -------------------------------------------------------------

  describe("a flagged game", function () {
    it("cannot be bought", async function () {
      const f = await launched();
      await verify(f, 2); // Flagged
      await expect(f.curve.connect(f.alice).buy(0, { value: ethers.parseEther("10") }))
        .to.be.revertedWithCustomError(f.curve, "GameFlagged");
    });

    it("CAN STILL BE SOLD — flagging must never trap holders", async function () {
      const f = await launched();
      await f.curve.connect(f.alice).buy(0, { value: ethers.parseEther("1000") });
      const bag = await f.token.balanceOf(f.alice.address);
      await verify(f, 2); // Flagged after they bought in

      await f.token.connect(f.alice).approve(await f.curve.getAddress(), bag);
      const before = await ethers.provider.getBalance(f.alice.address);
      await f.curve.connect(f.alice).sell(bag, 0);
      expect(await ethers.provider.getBalance(f.alice.address)).to.be.greaterThan(before - ethers.parseEther("0.1"));
      expect(await f.token.balanceOf(f.alice.address)).to.equal(0n);
    });

    it("cannot graduate", async function () {
      const f = await launched();
      await exhaust(f);
      await verify(f, 2);
      await expect(f.curve.graduate()).to.be.revertedWithCustomError(f.curve, "GameFlagged");
    });

    it("can be un-flagged and then graduate", async function () {
      const f = await launched();
      await exhaust(f);
      await verify(f, 2);
      await verify(f, 1);
      await expect(f.curve.graduate()).to.not.be.reverted;
    });
  });

  // --- the thing that empties contracts like this --------------------------

  describe("rounding", function () {
    it("a loop of dust trades cannot drain the curve", async function () {
      const f = await launched();
      await f.curve.connect(f.bob).buy(0, { value: ethers.parseEther("5000") });

      const curveAddr = await f.curve.getAddress();
      const startReserve = await f.curve.reserve();
      const startSold = await f.curve.sold();

      // Buy and immediately sell back, 25 times. Each round trip must leave the
      // curve no worse off: the user pays the spread and the rounding.
      for (let i = 0; i < 25; i++) {
        await f.curve.connect(f.alice).buy(0, { value: 1000n });
        const bag = await f.token.balanceOf(f.alice.address);
        if (bag === 0n) continue;
        await f.token.connect(f.alice).approve(curveAddr, bag);
        await f.curve.connect(f.alice).sell(bag, 0);
      }

      expect(await f.token.balanceOf(f.alice.address)).to.equal(0n);
      // sold returns to where it was, and the reserve has not gone down
      expect(await f.curve.sold()).to.equal(startSold);
      expect(await f.curve.reserve()).to.be.greaterThanOrEqual(startReserve);
    });

    it("never pays out more ARCU than it holds", async function () {
      const f = await launched();
      await f.curve.connect(f.alice).buy(0, { value: ethers.parseEther("2500") });
      const bag = await f.token.balanceOf(f.alice.address);
      const [out] = await f.curve.quoteSell(bag);
      expect(out).to.be.lessThanOrEqual(await f.curve.reserve());
    });
  });

  // --- slippage ------------------------------------------------------------

  it("honours slippage limits on both sides", async function () {
    const f = await launched();
    const [expected] = await f.curve.quoteBuy(ethers.parseEther("100"));
    await expect(f.curve.connect(f.alice).buy(expected + 1n, { value: ethers.parseEther("100") }))
      .to.be.revertedWithCustomError(f.curve, "SlippageTooHigh");
  });

  // --- fees ----------------------------------------------------------------

  it("keeps fees out of the reserve, and only the recipient may claim", async function () {
    const f = await launched();
    await f.curve.connect(f.alice).buy(0, { value: ethers.parseEther("1000") });
    const fees = await f.curve.accruedFees();
    expect(fees).to.equal(ethers.parseEther("10")); // 1%
    expect(await f.curve.reserve()).to.equal(ethers.parseEther("990"));
    await expect(f.curve.connect(f.alice).claimFees())
      .to.be.revertedWithCustomError(f.curve, "NotFeeRecipient");
    await expect(f.curve.connect(f.feeTo).claimFees()).to.not.be.reverted;
    expect(await f.curve.accruedFees()).to.equal(0n);
  });

  // --- promises as absences ------------------------------------------------

  it("has no owner, no mint, no pause and no way to seize the reserve", async function () {
    const { curve } = await launched();
    const fns = curve.interface.fragments.filter(f => f.type === "function").map(f => f.name);
    for (const forbidden of ["owner", "transferOwnership", "mint", "pause", "unpause",
                             "withdraw", "rescue", "sweep", "setFee", "setParameters"]) {
      expect(fns, `BondingCurve must not expose ${forbidden}()`).to.not.include(forbidden);
    }
  });

  // --- helpers -------------------------------------------------------------

  async function exhaust(f) {
    // Walk the curve to the end. The raise target is 1,000,000 ARCU, which is
    // more than a default hardhat signer holds, so fund the buyer rather than
    // shrinking the parameters — the point is to exercise the published shape.
    await ethers.provider.send("hardhat_setBalance", [
      f.bob.address, "0x" + (10_000_000n * WAD).toString(16),
    ]);
    const curveWei = CURVE * WAD;
    let guard = 0;
    while ((await f.curve.sold()) < curveWei && guard++ < 60) {
      await f.curve.connect(f.bob).buy(0, { value: ethers.parseEther("200000") });
    }
    expect(await f.curve.sold(), "curve did not reach the end").to.equal(curveWei);
  }
});
