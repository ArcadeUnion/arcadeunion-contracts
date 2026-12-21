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
const __needs = ["site-pending/js/marketplace.js", "arcade-network/sdk/arcadeunion.js"];
const __missing = __needs.filter((n) => !hasSibling(n));
if (__missing.length) {
  describe.skip(`${__filename.split("/").pop()} — needs ${__missing.join(", ")}`, () => {
    it("skipped: not present in a contracts-only checkout", () => {});
  });
  return;
}

const { expect } = require("chai");
const { ethers } = require("hardhat");
const path = require("path");
const fs = require("fs");

/**
 * The marketplace page's hardcoded selectors and hand-rolled decoder.
 *
 * site-pending/js/marketplace.js ships no libraries, which is only defensible
 * if what it does by hand is verified somewhere. This is that somewhere. A
 * wrong selector would make the page read a different function and render
 * confident nonsense; a wrong decoder would misread prices, which is worse.
 */
describe("Marketplace page ABI", function () {
  const SRC = path.join(__dirname, "../../site-pending/js/marketplace.js");
  // describe.skip still RUNS this callback to collect the tests it is going to
  // mark pending, so the read has to be conditional as well as the describe.
  const src = fs.readFileSync(SRC, "utf8");

  /** Pull the pinned SEL table out of the page source without running it. */
  function pinnedSelectors() {
    const block = src.match(/const SEL = \{([\s\S]*?)\};/);
    expect(block, "SEL table not found in marketplace.js").to.not.equal(null);
    const out = {};
    for (const m of block[1].matchAll(/(\w+):\s*"(0x[0-9a-f]{8})"/g)) out[m[1]] = m[2];
    return out;
  }

  it("every pinned selector matches the compiled contract", async function () {
    const market = await ethers.getContractFactory("ArcadeMarketplace");
    const pinned = pinnedSelectors();
    expect(Object.keys(pinned).length, "no selectors parsed").to.be.greaterThan(0);

    for (const [name, sel] of Object.entries(pinned)) {
      const frag = market.interface.getFunction(name);
      expect(frag, `${name} is not a function on ArcadeMarketplace`).to.not.equal(null);
      expect(frag.selector, `${name} (${frag.format("sighash")})`).to.equal(sel);
    }
  });

  /**
   * Pull a top-level binding's literal out of the page source.
   *
   * These two checks were silently red from the day the page became
   * chain-aware: they matched `const NAME = "0x…"`, the page changed those to
   * `let` so adoptChain() could reassign them, the match returned null and the
   * test died on `null[1]` rather than on anything it was asking about. Hence
   * both keywords, and an error that names the binding when it is not there at
   * all — a test that cannot find what it is checking must say so, not throw.
   */
  function binding(name, pattern) {
    const m = src.match(new RegExp(`(?:const|let) ${name} = "(${pattern})"`));
    expect(m, `marketplace.js has no top-level ${name} to check`).to.not.equal(null);
    return m[1];
  }

  it("the address the page falls back to is the one recorded for mainnet", function () {
    const sdk = fs.readFileSync(
      path.join(__dirname, "../../arcade-network/sdk/arcadeunion.js"), "utf8");
    expect(sdk, "SDK does not carry the page's marketplace address")
      .to.contain(binding("MARKET", "0x[0-9a-fA-F]{40}"));
  });

  it("the page's genesis hash is the mainnet one, so it cannot render Fuji's numbers", function () {
    // assert-chain.js owns the canonical table. Chain ID 242424 is shared, so
    // this hash is the page's only defence against rendering the testnet's
    // listings as if they were real.
    const { GENESIS } = require("../scripts/assert-chain");
    const pageGenesis = binding("GENESIS", "0x[0-9a-f]{64}");
    expect(pageGenesis).to.equal(GENESIS.arcademainnet);
    expect(pageGenesis).to.not.equal(GENESIS.arcadefuji);
  });

  /**
   * The defaults above are only half the story now. adoptChain() will move the
   * page onto whichever chain the index reports, so the CHAINS table decides
   * what it is WILLING to move to — and an entry pointing the mainnet genesis
   * at a testnet RPC would render Fuji's listings under mainnet's name without
   * either binding above changing.
   */
  it("maps each genesis in its chain table to the matching chain's RPC", function () {
    const { GENESIS } = require("../scripts/assert-chain");
    const table = src.slice(src.indexOf("const CHAINS = {"));
    for (const [network, hash] of Object.entries(GENESIS)) {
      const entry = table.match(
        new RegExp(`"${hash}":\\s*\\{\\s*rpc:\\s*"([^"]+)"`, "i"));
      if (!entry) continue;                       // not every chain need be listed
      const host = entry[1];
      const isMain = network === "arcademainnet";
      expect(host.includes("mainnet."), `${network} -> ${host}`).to.equal(isMain);
    }
  });

  /**
   * The decoder reads activeListings(uint256,uint256) -> (uint256[], Listing[])
   * by walking 32-byte words. This runs the real page function against calldata
   * that ethers encoded, so a layout assumption that is merely plausible fails
   * here rather than on the site.
   */
  it("decodes a listings page byte-identically to ethers", async function () {
    const market = await ethers.getContractFactory("ArcadeMarketplace");
    const frag = market.interface.getFunction("activeListings");
    const coder = ethers.AbiCoder.defaultAbiCoder();

    const rows = [
      { seller: "0x40aCeAfe831F75fd367F244888A8D2ebf22cb9Ec",
        collection: "0x2c74582baAf20E8b288455C0D2Df82eFe957B120",
        tokenId: 1n, amount: 1n, price: ethers.parseEther("10"), kind: 0, active: true },
      { seller: "0x0c1a9724943e6169146B8c4FcF7A1e70F5849FE4",
        collection: "0x4C6F6A6076f122d8EDF1072FB0184a188dC2D90C",
        tokenId: 7n, amount: 25n, price: ethers.parseEther("0.5"), kind: 1, active: true },
    ];
    const ids = [3n, 9n];
    const encoded = coder.encode(
      frag.outputs.map((o) => o.format("full")),
      [ids, rows.map((r) => [r.seller, r.collection, r.tokenId, r.amount, r.price, r.kind, r.active])]
    );

    // Run the page's own decoder, lifted out of the IIFE.
    const decode = new Function("hex", `
      ${src.match(/const word = [\s\S]*?const num = [^\n]*\n/)[0]}
      ${src.match(/function decodeListings\(hex\) \{[\s\S]*?\n  \}/)[0]}
      return decodeListings(hex);
    `);
    const got = decode(encoded);

    expect(got.length).to.equal(2);
    got.forEach((g, i) => {
      expect(g.id).to.equal(ids[i]);
      expect(g.seller.toLowerCase()).to.equal(rows[i].seller.toLowerCase());
      expect(g.collection.toLowerCase()).to.equal(rows[i].collection.toLowerCase());
      expect(g.tokenId).to.equal(rows[i].tokenId);
      expect(g.amount).to.equal(rows[i].amount);
      expect(g.price).to.equal(rows[i].price);
      expect(g.kind).to.equal(rows[i].kind);
    });
  });

  it("decodes an empty page as empty rather than throwing", function () {
    const coder = ethers.AbiCoder.defaultAbiCoder();
    const encoded = coder.encode(
      ["uint256[]", "tuple(address,address,uint256,uint256,uint256,uint8,bool)[]"], [[], []]);
    const decode = new Function("hex", `
      ${src.match(/const word = [\s\S]*?const num = [^\n]*\n/)[0]}
      ${src.match(/function decodeListings\(hex\) \{[\s\S]*?\n  \}/)[0]}
      return decodeListings(hex);
    `);
    expect(decode(encoded).length).to.equal(0);
  });
});
