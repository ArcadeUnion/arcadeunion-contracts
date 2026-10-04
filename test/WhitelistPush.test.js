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
const __needs = ["coordinator/src/whitelist"];
const __missing = __needs.filter((n) => !hasSibling(n));
if (__missing.length) {
  describe.skip(`${__filename.split("/").pop()} — needs ${__missing.join(", ")}`, () => {
    it("skipped: not present in a contracts-only checkout", () => {});
  });
  return;
}

const { expect } = require("chai");
const { ethers } = require("hardhat");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { open: openDb } = require("../../coordinator/src/db");
const wl = require("../../coordinator/src/whitelist");

/**
 * The coordinator's invite list against the REAL LicenceSale.
 *
 * Everything else about the whitelist is cosmetic; this is the part that
 * decides who can actually buy. Worth testing against a deployed contract
 * rather than a mock, because the failure mode — somebody wearing the role who
 * cannot buy on the day — only shows up at this boundary.
 */
describe("whitelist → setInvited", function () {
  async function deploy() {
    const [deployer, admin, treasury, ops] = await ethers.getSigners();
    const Token = await ethers.getContractFactory("ArcadeUnionToken");
    const arcu = await Token.deploy(treasury.address, admin.address);
    const Usdc = await ethers.getContractFactory("USDCARC");
    const usdc = await Usdc.deploy();
    const Lic = await ethers.getContractFactory("FounderNodeLicence");
    const licence = await Lic.deploy(admin.address, "x");
    const Sale = await ethers.getContractFactory("LicenceSale");
    const sale = await Sale.deploy(await licence.getAddress(), await arcu.getAddress(),
      await usdc.getAddress(), treasury.address, ops.address, admin.address);

    const db = openDb(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wlpush-")), "t.db"));
    return { sale, admin, db, address: await sale.getAddress(), provider: ethers.provider };
  }

  /** A linked member holding a spot. */
  function spot(db, wallet, n) {
    db.prepare(`INSERT INTO discord_links (discord_id, wallet, username, linked_at)
                VALUES (?,?,?,?)`)
      .run(String(100000000000000000n + BigInt(n)), wallet.toLowerCase(), `m${n}`, new Date().toISOString());
    wl.add(db, { wallet });
  }

  it("a dry run reports the difference and sends nothing", async () => {
    const f = await deploy();
    const wallets = (await ethers.getSigners()).slice(5, 9);
    wallets.forEach((w, i) => spot(f.db, w.address, i));

    const r = await wl.push(f.db, { address: f.address, provider: f.provider, dryRun: true });
    expect(r.onList).to.equal(4);
    expect(r.missing.length).to.equal(4);
    expect(r.sent).to.equal(0);
    expect(await f.sale.waveInvitedCount()).to.equal(0n, "a dry run touches nothing");
  });

  it("pushes the list on chain and records only what the chain confirmed", async () => {
    const f = await deploy();
    const wallets = (await ethers.getSigners()).slice(5, 9);
    wallets.forEach((w, i) => spot(f.db, w.address, i));

    const r = await wl.push(f.db, {
      address: f.address, signer: f.sale.connect(f.admin).runner,
      provider: f.provider, dryRun: false,
    });
    expect(r.sent).to.equal(4);
    expect(r.txHash).to.match(/^0x[0-9a-f]{64}$/);
    expect(await f.sale.waveInvitedCount()).to.equal(4n);

    for (const w of wallets) expect(await f.sale.waveInvited(w.address)).to.equal(true);
    const rows = wl.list(f.db);
    expect(rows.every((x) => x.invited_at && x.invited_tx === r.txHash)).to.equal(true);
  });

  it("a second push sends nothing — only the difference ever goes on chain", async () => {
    const f = await deploy();
    const wallets = (await ethers.getSigners()).slice(5, 8);
    wallets.forEach((w, i) => spot(f.db, w.address, i));

    await wl.push(f.db, { address: f.address, signer: f.sale.connect(f.admin).runner,
                          provider: f.provider, dryRun: false });
    const again = await wl.push(f.db, { address: f.address, signer: f.sale.connect(f.admin).runner,
                                        provider: f.provider, dryRun: false });
    expect(again.sent).to.equal(0);
    expect(again.txHash).to.equal(null);
    expect(again.note).to.match(/already invited/);
    expect(await f.sale.waveInvitedCount()).to.equal(3n, "no double counting");
  });

  it("adding somebody later pushes only them", async () => {
    const f = await deploy();
    const all = await ethers.getSigners();
    spot(f.db, all[5].address, 5);
    await wl.push(f.db, { address: f.address, signer: f.sale.connect(f.admin).runner,
                          provider: f.provider, dryRun: false });

    spot(f.db, all[6].address, 6);
    const r = await wl.push(f.db, { address: f.address, signer: f.sale.connect(f.admin).runner,
                                    provider: f.provider, dryRun: false });
    expect(r.sent).to.equal(1);
    expect(r.missing).to.deep.equal([all[6].address.toLowerCase()]);
    expect(await f.sale.waveInvitedCount()).to.equal(2n);
  });

  it("refuses once the wave has opened, rather than letting it revert", async () => {
    const f = await deploy();
    const all = await ethers.getSigners();
    spot(f.db, all[5].address, 5);
    await f.sale.connect(f.admin).openWave(3 * 24 * 60 * 60);

    await expect(wl.push(f.db, { address: f.address, signer: f.sale.connect(f.admin).runner,
                                 provider: f.provider, dryRun: false }))
      .to.be.rejectedWith(/already opened/);
  });

  it("the diff is the truth about who could actually buy", async () => {
    const f = await deploy();
    const all = await ethers.getSigners();
    spot(f.db, all[5].address, 5);
    spot(f.db, all[6].address, 6);

    // invite ONE of them directly, as if it had been done by hand
    await f.sale.connect(f.admin).setInvited([all[5].address], true);

    const d = await wl.chainDiff(f.db, { address: f.address, provider: f.provider });
    expect(d.onList).to.equal(2);
    expect(d.onChain).to.equal(1);
    expect(d.present).to.deep.equal([all[5].address.toLowerCase()]);
    expect(d.missing).to.deep.equal([all[6].address.toLowerCase()]);
    expect(d.capPerWallet).to.equal(20);
    expect(d.waveOpened).to.equal(false);
  });
});
