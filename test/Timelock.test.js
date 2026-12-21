const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const DELAY = 48n * 60n * 60n;          // 172,800 seconds
const ZERO = ethers.ZeroHash;
const NO_PREDECESSOR = ethers.ZeroHash;
const SALT = ethers.ZeroHash;

/**
 * The 48-hour delay between the treasury Safe and DEFAULT_ADMIN_ROLE.
 *
 * `safe` here stands in for the real 2-of-2 Safe. A Safe is just an address to
 * the token and the timelock, so an EOA models it exactly for every property
 * below; what a Safe adds is how that address produces a signature, which is
 * not what these tests are about.
 */
async function deploy() {
  const [deployer, safe, treasury, nodes, games, eco, stranger] =
    await ethers.getSigners();

  const Token = await ethers.getContractFactory("ArcadeUnionToken");
  // The live token's admin IS the Safe. That is the state this starts from.
  const token = await Token.deploy(treasury.address, safe.address);

  const Lock = await ethers.getContractFactory("ArcadeUnionTimelock");
  const lock = await Lock.deploy(DELAY, [safe.address], [safe.address], ethers.ZeroAddress);

  const genesis = BigInt(await time.latest()) + 100n;
  const Ctrl = await ethers.getContractFactory("EmissionController");
  const ctrl = await Ctrl.deploy(
    await token.getAddress(), nodes.address, games.address, eco.address,
    genesis, safe.address
  );

  const ADMIN = await token.DEFAULT_ADMIN_ROLE();
  const MINTER = await token.MINTER_ROLE();
  return { token, lock, ctrl, ADMIN, MINTER, deployer, safe, treasury, stranger };
}

/** The calldata for "grant MINTER_ROLE to the EmissionController". */
const grantMinterCall = (token, MINTER, to) =>
  token.interface.encodeFunctionData("grantRole", [MINTER, to]);

describe("ArcadeUnionTimelock", () => {
  describe("how it is configured", () => {
    it("holds the delay at 48 hours", async () => {
      const { lock } = await deploy();
      expect(await lock.getMinDelay()).to.equal(DELAY);
    });

    it("gives the Safe proposer, canceller and executor, and nobody else", async () => {
      const { lock, safe, stranger } = await deploy();
      for (const name of ["PROPOSER_ROLE", "CANCELLER_ROLE", "EXECUTOR_ROLE"]) {
        const role = await lock[name]();
        expect(await lock.hasRole(role, safe.address), name).to.equal(true);
        expect(await lock.hasRole(role, stranger.address), name).to.equal(false);
      }
    });

    // THE BACKDOOR TEST. Passing a non-zero `admin` leaves an address that can
    // hand itself PROPOSER_ROLE and schedule freely — the delay would still be
    // 48 hours, but who may start the clock would no longer be only the Safe.
    it("has no admin role holder, so there is no way round the delay", async () => {
      const { lock, deployer, safe, stranger } = await deploy();
      const ADMIN = await lock.DEFAULT_ADMIN_ROLE();
      for (const who of [deployer, safe, stranger]) {
        expect(await lock.hasRole(ADMIN, who.address), who.address).to.equal(false);
      }
      // Self-administered: only the timelock itself, through itself.
      expect(await lock.hasRole(ADMIN, await lock.getAddress())).to.equal(true);
    });
  });

  describe("the delay actually delays", () => {
    it("refuses to execute before 48 hours have passed", async () => {
      const { token, lock, ctrl, MINTER, safe } = await deploy();
      const to = await token.getAddress();
      const data = grantMinterCall(token, MINTER, await ctrl.getAddress());

      await lock.connect(safe).schedule(to, 0, data, NO_PREDECESSOR, SALT, DELAY);
      await time.increase(DELAY - 60n);          // one minute short
      await expect(
        lock.connect(safe).execute(to, 0, data, NO_PREDECESSOR, SALT)
      ).to.be.revertedWithCustomError(lock, "TimelockUnexpectedOperationState");
    });

    it("refuses a schedule that asks for less than the minimum delay", async () => {
      const { token, lock, ctrl, MINTER, safe } = await deploy();
      await expect(lock.connect(safe).schedule(
        await token.getAddress(), 0,
        grantMinterCall(token, MINTER, await ctrl.getAddress()),
        NO_PREDECESSOR, SALT, DELAY - 1n
      )).to.be.revertedWithCustomError(lock, "TimelockInsufficientDelay");
    });

    it("lets nobody but the Safe schedule anything", async () => {
      const { token, lock, ctrl, MINTER, stranger } = await deploy();
      await expect(lock.connect(stranger).schedule(
        await token.getAddress(), 0,
        grantMinterCall(token, MINTER, await ctrl.getAddress()),
        NO_PREDECESSOR, SALT, DELAY
      )).to.be.revertedWithCustomError(lock, "AccessControlUnauthorizedAccount");
    });

    // The point of the delay is not that it blocks. It is that it is VISIBLE
    // while it runs and can be called off — which is what makes a coerced
    // signature worthless rather than merely slow.
    it("announces the operation on-chain the moment it is scheduled", async () => {
      const { token, lock, ctrl, MINTER, safe } = await deploy();
      const to = await token.getAddress();
      const data = grantMinterCall(token, MINTER, await ctrl.getAddress());
      await expect(lock.connect(safe).schedule(to, 0, data, NO_PREDECESSOR, SALT, DELAY))
        .to.emit(lock, "CallScheduled");
      const id = await lock.hashOperation(to, 0, data, NO_PREDECESSOR, SALT);
      expect(await lock.isOperationPending(id)).to.equal(true);
      expect(await lock.getTimestamp(id)).to.be.greaterThan(await time.latest());
    });

    it("can be cancelled while it waits", async () => {
      const { token, lock, ctrl, MINTER, safe } = await deploy();
      const to = await token.getAddress();
      const data = grantMinterCall(token, MINTER, await ctrl.getAddress());
      await lock.connect(safe).schedule(to, 0, data, NO_PREDECESSOR, SALT, DELAY);
      const id = await lock.hashOperation(to, 0, data, NO_PREDECESSOR, SALT);
      await lock.connect(safe).cancel(id);
      expect(await lock.isOperation(id)).to.equal(false);
      await time.increase(DELAY + 1n);
      await expect(lock.connect(safe).execute(to, 0, data, NO_PREDECESSOR, SALT))
        .to.be.revertedWithCustomError(lock, "TimelockUnexpectedOperationState");
    });
  });

  describe("the handover, in the only order that is survivable", () => {
    it("passes admin to the timelock and leaves the Safe unable to grant directly", async () => {
      const { token, lock, ctrl, ADMIN, MINTER, safe } = await deploy();
      const lockAddr = await lock.getAddress();

      // 1. GRANT FIRST. Both hold it for a moment; that overlap is the whole
      //    safety margin and must be verified on-chain before step 2.
      await token.connect(safe).grantRole(ADMIN, lockAddr);
      expect(await token.hasRole(ADMIN, lockAddr)).to.equal(true);
      expect(await token.hasRole(ADMIN, safe.address)).to.equal(true);

      // 2. Only then renounce.
      await token.connect(safe).renounceRole(ADMIN, safe.address);
      expect(await token.hasRole(ADMIN, safe.address)).to.equal(false);
      expect(await token.hasRole(ADMIN, lockAddr)).to.equal(true);

      // The Safe can no longer reach the token except through the delay.
      await expect(token.connect(safe).grantRole(MINTER, await ctrl.getAddress()))
        .to.be.revertedWithCustomError(token, "AccessControlUnauthorizedAccount");
    });

    // THE BRICK. ArcadeUnionToken is not upgradeable and DEFAULT_ADMIN_ROLE is
    // the only path to MINTER_ROLE, so renouncing before granting ends the
    // emission schedule permanently. This is here so the order is a failing
    // test and not a sentence in a runbook somebody skims.
    it("would kill the token forever if the renounce came first", async () => {
      const { token, ctrl, ADMIN, MINTER, safe } = await deploy();
      await token.connect(safe).renounceRole(ADMIN, safe.address);

      // Nothing can grant MINTER_ROLE now. Not the Safe, not a timelock
      // deployed afterwards, not anybody — and the contract cannot be upgraded.
      await expect(token.connect(safe).grantRole(MINTER, await ctrl.getAddress()))
        .to.be.revertedWithCustomError(token, "AccessControlUnauthorizedAccount");
      await expect(token.connect(safe).grantRole(ADMIN, safe.address))
        .to.be.revertedWithCustomError(token, "AccessControlUnauthorizedAccount");
    });

    it("still lets the emission schedule start — 48 hours later", async () => {
      const { token, lock, ctrl, ADMIN, MINTER, safe } = await deploy();
      const lockAddr = await lock.getAddress();
      const ctrlAddr = await ctrl.getAddress();
      await token.connect(safe).grantRole(ADMIN, lockAddr);
      await token.connect(safe).renounceRole(ADMIN, safe.address);

      const to = await token.getAddress();
      const data = grantMinterCall(token, MINTER, ctrlAddr);
      await lock.connect(safe).schedule(to, 0, data, NO_PREDECESSOR, SALT, DELAY);
      await time.increase(DELAY + 1n);
      await lock.connect(safe).execute(to, 0, data, NO_PREDECESSOR, SALT);

      expect(await token.hasRole(MINTER, ctrlAddr)).to.equal(true);
    });

    // Minting the remaining 18B is the attack the delay exists for. It is still
    // possible — it just cannot be sudden, and it cannot be quiet.
    it("makes seizing the uncapped 18B take two days and announce itself", async () => {
      const { token, lock, ADMIN, MINTER, safe, stranger } = await deploy();
      const lockAddr = await lock.getAddress();
      await token.connect(safe).grantRole(ADMIN, lockAddr);
      await token.connect(safe).renounceRole(ADMIN, safe.address);

      const to = await token.getAddress();
      const data = grantMinterCall(token, MINTER, stranger.address);
      await lock.connect(safe).schedule(to, 0, data, NO_PREDECESSOR, SALT, DELAY);

      // Visible to anybody watching, for two full days, before it can do a thing.
      const id = await lock.hashOperation(to, 0, data, NO_PREDECESSOR, SALT);
      expect(await lock.isOperationPending(id)).to.equal(true);
      expect(await token.hasRole(MINTER, stranger.address)).to.equal(false);
      await expect(lock.connect(safe).execute(to, 0, data, NO_PREDECESSOR, SALT))
        .to.be.revertedWithCustomError(lock, "TimelockUnexpectedOperationState");
    });
  });

  // The live parameters, pinned. If any of these change the runbook is wrong.
  describe("the numbers the runbook depends on", () => {
    it("is 172,800 seconds, which is 48 hours", async () => {
      expect(DELAY).to.equal(172800n);
    });

    it("leaves 18,000,000,000 ARCU mintable, which is what is being protected", async () => {
      const { token } = await deploy();
      const cap = await token.MAX_SUPPLY();
      expect(cap - (await token.totalSupply())).to.equal(ethers.parseEther("18000000000"));
    });
  });
});
