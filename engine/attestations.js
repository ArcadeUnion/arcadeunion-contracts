/**
 * Attestation batches: things a game vouched for, published so they can be checked.
 *
 * The leaf is deliberately identical in shape to a leaderboard placing —
 * (batchId, account, code) — so AttestationRegistry and LeaderboardPrizePool
 * produce roots a single contract can verify without knowing which it came from.
 * Where a placing puts a rank in `code`, an attestation puts a code identifying
 * WHAT is being attested.
 */
const { ethers } = require("ethers");
const { buildFromLeaves } = require("./merkle");
const { placeLeaf } = require("./leaderboard");

/** A stable numeric code for a named achievement, so the same name always maps the same way. */
function codeFor(name) {
  // 64 bits is ample and keeps the number readable in logs and explorers.
  return BigInt(ethers.keccak256(ethers.toUtf8Bytes(name))) >> 192n;
}

/**
 * @param batchId bytes32
 * @param records [{ account, name | code }]
 * @returns { root, proofs: Map<`${account}:${code}`, string[]>, records }
 */
function buildBatch(batchId, records) {
  if (records.length === 0) throw new Error("an empty batch attests to nothing");

  const seen = new Set();
  const normalised = records.map((r) => {
    const account = ethers.getAddress(r.account);
    const code = r.code !== undefined ? BigInt(r.code) : codeFor(r.name);
    // One claim per account per batch is all the contract will allow, so two
    // records for the same account in one batch means one of them is unclaimable.
    if (seen.has(account.toLowerCase())) {
      throw new Error(`${account} appears twice in one batch — split them across batches`);
    }
    seen.add(account.toLowerCase());
    return { account, code, name: r.name ?? null };
  });

  const { root, proofs: byIndex } = buildFromLeaves(
    normalised.map((r) => placeLeaf(batchId, r.account, r.code))
  );
  const proofs = new Map();
  normalised.forEach((r, i) => proofs.set(r.account.toLowerCase(), byIndex[i]));
  return { root, proofs, records: normalised };
}

/** Rebuild a published batch and check it matches. The audit anyone can run. */
function verifyBatch(batchId, records, claimedRoot) {
  const { root } = buildBatch(batchId, records);
  return { ok: root.toLowerCase() === String(claimedRoot).toLowerCase(), root };
}

module.exports = { codeFor, buildBatch, verifyBatch };
