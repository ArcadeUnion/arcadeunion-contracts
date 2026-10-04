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
const __needs = ["site-pending/js/arcade-abi.js"];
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
 * The portal's hand-rolled ABI encoder, checked byte-for-byte against ethers.
 *
 * The portal ships no libraries, which is only defensible if the encoding it
 * does by hand is verified somewhere. This is that somewhere. If a signature
 * drifts or an offset is wrong, this fails rather than a user signing a
 * transaction that does the wrong thing.
 */
describe("Developer portal ABI encoding", function () {
  const global_ = {};
  before(() => {
    const src = fs.readFileSync(
      path.join(__dirname, "../../site-pending/js/arcade-abi.js"), "utf8");
    new Function("window", src)(global_);   // the IIFE attaches to `window`
  });

  const coder = ethers.AbiCoder.defaultAbiCoder();

  it("encodes every argument shape identically to ethers", () => {
    const cases = [
      [["string", "string", "uint256", "address", "string"],
       ["Pixel Racers Fuel", "RACE", 100000000n, "0x40aCeAfe831F75fd367F244888A8D2ebf22cb9Ec", "Pixel Racers"]],
      [["string", "string", "string", "uint256", "address", "string"],
       ["Drivers", "DRIVER", "https://x.example/{id}", 10000n, "0x40aCeAfe831F75fd367F244888A8D2ebf22cb9Ec", "Pixel Racers"]],
      [["string", "string", "address", "string"],
       ["Items", "ipfs://qm/{id}.json", "0x40aCeAfe831F75fd367F244888A8D2ebf22cb9Ec", "Pixel Racers"]],
      [["string", "string", "string", "address"],
       ["Pixel Racers", "https://pixelracers.example", "ipfs://meta", ethers.ZeroAddress]],
      [["uint256", "address"], [1n, "0x2c74582baAf20E8b288455C0D2Df82eFe957B120"]],
      // edge cases: empty string, unicode, a string that lands exactly on 32 bytes
      [["string"], [""]],
      [["string"], ["日本語のゲーム"]],
      [["string"], ["x".repeat(32)]],
      [["string"], ["x".repeat(33)]],
      [["string", "string"], ["", "second"]],
    ];
    for (const [types, values] of cases) {
      const mine = "0x" + global_.ArcadeAbi.encodeArgs(types, values);
      const theirs = coder.encode(types, values);
      expect(mine, `types ${types.join(",")}`).to.equal(theirs.toLowerCase());
    }
  });

  it("every pinned selector matches the compiled contract", async () => {
    const S = global_.ArcadeAbi.SEL;
    const expectSel = async (contract, sig, pinned) => {
      const c = await ethers.getContractFactory(contract);
      const frag = c.interface.getFunction(sig);
      expect(frag.selector, `${contract}.${sig}`).to.equal(pinned);
    };
    await expectSel("GameTokenFactory", "createToken", S.createToken);
    await expectSel("GameTokenFactory", "tokenCount", S.tokenCount);
    await expectSel("GameNFTFactory",   "createCollection", S.createCollection);
    await expectSel("GameItemsFactory", "createCollection", S.createItems);
    await expectSel("ArcadeRegistry",   "registerGame", S.registerGame);
    await expectSel("ArcadeRegistry",   "linkNftContract", S.linkNftContract);
    await expectSel("ArcadeRegistry",   "linkItemContract", S.linkItemContract);
    await expectSel("ArcadeRegistry",   "gameCount", S.gameCount);
  });

  /**
   * The portal has no tuple encoder. It sends the ERC-2981 royalty struct as
   * two flat arguments, which is only safe because a STATIC tuple is encoded
   * inline in the head with no offset. This proves the claim against ethers
   * rather than leaving it as a comment, because if it were ever false a
   * creator would sign a collection with a royalty pointing somewhere else.
   */
  it("a full createCollection calldata, royalty tuple and all, matches ethers", async () => {
    const f = await ethers.getContractFactory("GameNFTFactory");
    const royaltyCases = [
      ["0x40aCeAfe831F75fd367F244888A8D2ebf22cb9Ec", 500n],
      [ethers.ZeroAddress, 0n],
      ["0x2c74582baAf20E8b288455C0D2Df82eFe957B120", 1000n],
    ];
    for (const roy of royaltyCases) {
      const head = ["Drivers", "DRIVER", "https://x.example/{id}", 10000n,
                    "0x40aCeAfe831F75fd367F244888A8D2ebf22cb9Ec", "Pixel Racers"];
      const theirs = f.interface.encodeFunctionData("createCollection", [...head, roy]);
      const mine = global_.ArcadeAbi.encodeCall(global_.ArcadeAbi.SEL.createCollection,
        ["string", "string", "string", "uint256", "address", "string", "address", "uint96"],
        [...head, roy[0], roy[1]]);
      expect(mine, `royalty ${roy[0]} @ ${roy[1]}`).to.equal(theirs.toLowerCase());
    }
  });

  it("a full createToken calldata matches what ethers would send", async () => {
    const f = await ethers.getContractFactory("GameTokenFactory");
    const args = ["Pixel Racers Fuel", "RACE", 100000000n,
                  "0x40aCeAfe831F75fd367F244888A8D2ebf22cb9Ec", "Pixel Racers"];
    const theirs = f.interface.encodeFunctionData("createToken", args);
    const mine = global_.ArcadeAbi.encodeCall(global_.ArcadeAbi.SEL.createToken,
      ["string", "string", "uint256", "address", "string"], args);
    expect(mine).to.equal(theirs.toLowerCase());
  });

  it("decodes strings, addresses and uints back out", () => {
    const A = global_.ArcadeAbi;
    expect(A.decodeString(coder.encode(["string"], ["Pixel Racers"]))).to.equal("Pixel Racers");
    expect(A.decodeString(coder.encode(["string"], [""]))).to.equal("");
    expect(A.decodeString(coder.encode(["string"], ["日本語"]))).to.equal("日本語");
    expect(A.decodeAddress(coder.encode(["address"], ["0x40aCeAfe831F75fd367F244888A8D2ebf22cb9Ec"])))
      .to.equal("0x40aceafe831f75fd367f244888a8d2ebf22cb9ec");
    expect(A.decodeUint(coder.encode(["uint256"], [12345n]))).to.equal(12345n);
  });

  it("refuses a malformed address rather than encoding rubbish", () => {
    expect(() => global_.ArcadeAbi.encodeArgs(["address"], ["0xnope"])).to.throw(/not an address/);
    expect(() => global_.ArcadeAbi.encodeArgs(["bytes32"], ["0x00"])).to.throw(/unsupported type/);
  });
});
