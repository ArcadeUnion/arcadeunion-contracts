/**
 * Some tests here deliberately reach OUTSIDE this repository.
 *
 * They check that things which must agree actually do: that the website's
 * hand-rolled ABI encoder matches the compiled contracts, that the coordinator's
 * leaderboard settlement reconciles against the on-chain payout, that a
 * whitelist built off-chain pushes on-chain correctly. Those are real
 * cross-boundary guarantees and they belong in a test, not a comment.
 *
 * But this repository is also published on its own so the contracts can be
 * audited, and then the siblings are not there. A suite that hard-fails on a
 * missing directory tells somebody who has just cloned it that the code is
 * broken, which is both untrue and the worst possible first impression.
 *
 * So those tests SKIP, visibly and with a reason, when the sibling is absent,
 * and run normally when it is present. `npx hardhat test` passes either way,
 * and nobody has to know which layout they are in.
 */
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..", "..");

/** Absolute path to something in a sibling package. */
const sibling = (rel) => path.join(ROOT, "..", rel);

/** Is that sibling actually here? */
function hasSibling(rel) {
  const p = sibling(rel);
  // require() resolves extensionless module paths; existsSync does not.
  return fs.existsSync(p) || fs.existsSync(p + ".js");
}

/**
 * `describe` when every listed sibling is present, `describe.skip` when any is
 * missing — and it says which one, once, so a skip is never a mystery.
 */
function describeIfSiblings(rels, title, fn) {
  const missing = rels.filter((r) => !hasSibling(r));
  if (missing.length === 0) return describe(title, fn);
  console.log(
    `  (skipping "${title}" — needs ${missing.join(", ")}, not present in a ` +
    `contracts-only checkout)`
  );
  return describe.skip(title, fn);
}

module.exports = { sibling, hasSibling, describeIfSiblings };
