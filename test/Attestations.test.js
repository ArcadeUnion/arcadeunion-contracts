const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { codeFor, buildBatch, verifyBatch } = require("../engine/attestations");

const HOUR = 3600;
const KIND = { WEAPON: 0, LAND: 1, BLUEPRINT: 2, MEMORY: 3 };

async function setup() {
  const [deployer, admin, operator, guardian, alice, bob, carol] = await ethers.getSigners();
  const Pool = await ethers.getContractFactory("LeaderboardPrizePool");
  const pool = await Pool.deploy(admin.address);

  const Reg = await ethers.getContractFactory("AttestationRegistry");
  const reg = await Reg.deploy(admin.address);
  await reg.connect(admin).grantRole(await reg.OPERATOR_ROLE(), operator.address);
  await reg.connect(admin).grantRole(await reg.GUARDIAN_ROLE(), guardian.address);

  const Items = await ethers.getContractFactory("GameItems");
  const items = await Items.deploy("The Unfinish'd", "UNFD", "ipfs://m/", admin.address, await pool.getAddress());
  await items.connect(admin).setRecordSource(await reg.getAddress(), true);

  return { pool, reg, items, deployer, admin, operator, guardian, alice, bob, carol };
}

async function publish(f, batchId, records, { window = 24 * HOUR, game = "The Unfinish'd" } = {}) {
  const { root, proofs } = buildBatch(batchId, records);
  await f.reg.connect(f.operator).publishBatch(batchId, game, root, "ipfs://batch", window);
  return { root, proofs };
}

describe("AttestationRegistry", () => {
  it("publishes a batch and settles it after the dispute window", async () => {
    const f = await setup();
    const id = ethers.id("launch-day");
    await publish(f, id, [{ account: f.alice.address, name: "launch-day" }]);

    let r = await f.reg.result(id);
    expect(r.settled).to.equal(false, "must be inert inside its window");
    await time.increase(24 * HOUR + 1);
    r = await f.reg.result(id);
    expect(r.settled).to.equal(true);
  });

  it("refuses an empty root, a short window, and a reused batch id", async () => {
    const f = await setup();
    const id = ethers.id("dup");
    await publish(f, id, [{ account: f.alice.address, name: "x" }]);
    await expect(publish(f, id, [{ account: f.bob.address, name: "x" }]))
      .to.be.revertedWithCustomError(f.reg, "BatchExists");
    await expect(f.reg.connect(f.operator).publishBatch(ethers.id("z"), "g", ethers.ZeroHash, "u", 24 * HOUR))
      .to.be.revertedWithCustomError(f.reg, "EmptyRoot");
    await expect(f.reg.connect(f.operator).publishBatch(ethers.id("y"), "g", ethers.id("r"), "u", 60))
      .to.be.revertedWithCustomError(f.reg, "DisputeWindowTooShort");
  });

  it("a guardian can withdraw a batch, and the operator cannot", async () => {
    const f = await setup();
    const id = ethers.id("withdrawn");
    await publish(f, id, [{ account: f.alice.address, name: "x" }]);
    await expect(f.reg.connect(f.operator).cancelBatch(id)).to.be.reverted;
    await f.reg.connect(f.guardian).cancelBatch(id);
    await time.increase(24 * HOUR + 1);
    expect((await f.reg.result(id)).settled).to.equal(false);
  });

  it("a cancelled batch id is spent — no quiet swap for a different one", async () => {
    const f = await setup();
    const id = ethers.id("spent");
    await publish(f, id, [{ account: f.alice.address, name: "x" }]);
    await f.reg.connect(f.guardian).cancelBatch(id);
    await expect(publish(f, id, [{ account: f.bob.address, name: "x" }]))
      .to.be.revertedWithCustomError(f.reg, "BatchExists");
  });

  it("cannot be withdrawn once the window has passed", async () => {
    const f = await setup();
    const id = ethers.id("late");
    await publish(f, id, [{ account: f.alice.address, name: "x" }]);
    await time.increase(24 * HOUR + 1);
    await expect(f.reg.connect(f.guardian).cancelBatch(id))
      .to.be.revertedWithCustomError(f.reg, "WindowPassed");
  });
});

describe("claiming an attestation", () => {
  it("a player in a settled batch mints the record", async () => {
    const f = await setup();
    const id = ethers.id("first-clear");
    const { proofs } = await publish(f, id, [
      { account: f.alice.address, name: "first-clear" },
      { account: f.bob.address, name: "first-clear" },
    ]);
    await time.increase(24 * HOUR + 1);

    await f.items.connect(f.alice).claimRecord(
      await f.reg.getAddress(), id, codeFor("first-clear"), proofs.get(f.alice.address.toLowerCase()));
    const tokenId = await f.items.tokenOfOwnerByIndex(f.alice.address, 0);
    const it = await f.items.itemOf(tokenId);
    expect(it.kind).to.equal(KIND.MEMORY);
    expect(it.origin).to.equal(id);
    expect(it.forgedBy).to.equal(f.alice.address);
  });

  it("cannot claim during the dispute window", async () => {
    const f = await setup();
    const id = ethers.id("early");
    const { proofs } = await publish(f, id, [{ account: f.alice.address, name: "early" }]);
    await expect(f.items.connect(f.alice).claimRecord(
      await f.reg.getAddress(), id, codeFor("early"), proofs.get(f.alice.address.toLowerCase())))
      .to.be.revertedWithCustomError(f.items, "ResultNotSettled");
  });

  it("cannot claim a different achievement than the one published", async () => {
    const f = await setup();
    const id = ethers.id("wrong-code");
    const { proofs } = await publish(f, id, [{ account: f.alice.address, name: "finished-campaign" }]);
    await time.increase(24 * HOUR + 1);
    await expect(f.items.connect(f.alice).claimRecord(
      await f.reg.getAddress(), id, codeFor("beat-the-final-boss"), proofs.get(f.alice.address.toLowerCase())))
      .to.be.revertedWithCustomError(f.items, "BadProof");
  });

  it("cannot claim somebody else's attestation", async () => {
    const f = await setup();
    const id = ethers.id("not-yours");
    const { proofs } = await publish(f, id, [
      { account: f.alice.address, name: "x" }, { account: f.bob.address, name: "x" }]);
    await time.increase(24 * HOUR + 1);
    await expect(f.items.connect(f.carol).claimRecord(
      await f.reg.getAddress(), id, codeFor("x"), proofs.get(f.alice.address.toLowerCase())))
      .to.be.revertedWithCustomError(f.items, "BadProof");
  });

  it("claims once per batch", async () => {
    const f = await setup();
    const id = ethers.id("once");
    const { proofs } = await publish(f, id, [{ account: f.alice.address, name: "once" }]);
    await time.increase(24 * HOUR + 1);
    const p = proofs.get(f.alice.address.toLowerCase());
    await f.items.connect(f.alice).claimRecord(await f.reg.getAddress(), id, codeFor("once"), p);
    await expect(f.items.connect(f.alice).claimRecord(await f.reg.getAddress(), id, codeFor("once"), p))
      .to.be.revertedWithCustomError(f.items, "AlreadyClaimed");
  });

  it("an unapproved source cannot be claimed against", async () => {
    const f = await setup();
    const Reg = await ethers.getContractFactory("AttestationRegistry");
    const rogue = await Reg.deploy(f.alice.address);
    await rogue.connect(f.alice).grantRole(await rogue.OPERATOR_ROLE(), f.alice.address);
    const id = ethers.id("rogue");
    const { root, proofs } = buildBatch(id, [{ account: f.alice.address, name: "everything" }]);
    await rogue.connect(f.alice).publishBatch(id, "g", root, "u", 24 * HOUR);
    await time.increase(24 * HOUR + 1);

    await expect(f.items.connect(f.alice).claimRecord(
      await rogue.getAddress(), id, codeFor("everything"), proofs.get(f.alice.address.toLowerCase())))
      .to.be.revertedWithCustomError(f.items, "SourceNotAllowed");
  });

  it("two sources may use the same batch id without blocking each other", async () => {
    const f = await setup();
    const Reg = await ethers.getContractFactory("AttestationRegistry");
    const second = await Reg.deploy(f.admin.address);
    await second.connect(f.admin).grantRole(await second.OPERATOR_ROLE(), f.operator.address);
    await f.items.connect(f.admin).setRecordSource(await second.getAddress(), true);

    const id = ethers.id("shared-id");
    const { proofs: p1 } = await publish(f, id, [{ account: f.alice.address, name: "a" }]);
    const b2 = buildBatch(id, [{ account: f.alice.address, name: "b" }]);
    await second.connect(f.operator).publishBatch(id, "other", b2.root, "u", 24 * HOUR);
    await time.increase(24 * HOUR + 1);

    await f.items.connect(f.alice).claimRecord(
      await f.reg.getAddress(), id, codeFor("a"), p1.get(f.alice.address.toLowerCase()));
    await f.items.connect(f.alice).claimRecord(
      await second.getAddress(), id, codeFor("b"), b2.proofs.get(f.alice.address.toLowerCase()));
    expect(await f.items.balanceOf(f.alice.address)).to.equal(2);
  });
});

describe("attestation engine", () => {
  const A = "0x" + "a".repeat(40), B = "0x" + "b".repeat(40);

  it("gives a name the same code every time", () => {
    expect(codeFor("first-clear")).to.equal(codeFor("first-clear"));
    expect(codeFor("first-clear")).to.not.equal(codeFor("First-Clear"));
  });

  it("rebuilds a published root from its records", () => {
    const id = ethers.id("audit");
    const records = [{ account: A, name: "x" }, { account: B, name: "y" }];
    const { root } = buildBatch(id, records);
    expect(verifyBatch(id, records, root).ok).to.equal(true);
  });

  it("catches an edited record list", () => {
    const id = ethers.id("tampered");
    const { root } = buildBatch(id, [{ account: A, name: "x" }]);
    expect(verifyBatch(id, [{ account: B, name: "x" }], root).ok).to.equal(false);
  });

  it("refuses an account listed twice in one batch", () => {
    const id = ethers.id("dupe");
    expect(() => buildBatch(id, [{ account: A, name: "x" }, { account: A, name: "y" }]))
      .to.throw(/appears twice/);
  });

  it("refuses an empty batch", () => {
    expect(() => buildBatch(ethers.id("empty"), [])).to.throw(/attests to nothing/);
  });
});
