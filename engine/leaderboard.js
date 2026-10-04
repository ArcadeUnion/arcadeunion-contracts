/**
 * Leaderboard ranking and settlement.
 *
 * Turns a pile of signed score entries into a ranking, and that ranking into a
 * Merkle root LeaderboardPrizePool can pay against.
 *
 * The leaf is (boardId, account, rank) and carries no amount, because the
 * contract derives the amount from a payout curve fixed when the board was
 * created. So everything here decides is WHO CAME WHERE, and that is
 * recomputable by anyone holding the same published entries — which is the
 * point of publishing them.
 */
const { ethers } = require("ethers");
const { buildFromLeaves, hashPair } = require("./merkle");

const BPS = 10_000;

// ---------------------------------------------------------------------------
// PAYOUT CURVES
//
// Every curve returns basis points per place, highest first, summing to exactly
// 10,000 with no zero entries — the two things createBoard() insists on.
// ---------------------------------------------------------------------------

/**
 * Largest-remainder apportionment with a floor of 1.
 *
 * Rounding each weight independently does not generally sum to 10,000, and a
 * board whose shares sum to 9,999 is rejected on creation. This hands the
 * shortfall to the places with the largest fractional parts, which keeps the
 * curve's shape and lands on the total exactly.
 */
function normaliseBps(weights) {
  const n = weights.length;
  if (n === 0) throw new Error("a payout curve needs at least one place");
  if (n > BPS) throw new Error(`cannot pay ${n} places from ${BPS} basis points`);
  if (weights.some((w) => !(w > 0))) throw new Error("every weight must be positive");

  const total = weights.reduce((a, b) => a + b, 0);
  const exact = weights.map((w) => (w / total) * BPS);
  const floored = exact.map((x) => Math.max(1, Math.floor(x)));

  let remainder = BPS - floored.reduce((a, b) => a + b, 0);
  if (remainder < 0) {
    // The floor of 1 overshot: claw back from the smallest places, never below 1.
    const order = floored.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0]);
    for (const [, i] of order) {
      if (remainder === 0) break;
      const take = Math.min(floored[i] - 1, -remainder);
      floored[i] -= take;
      remainder += take;
    }
    if (remainder !== 0) throw new Error("curve cannot be normalised — too many places");
  } else {
    const order = exact
      .map((x, i) => [x - Math.floor(x), i])
      .sort((a, b) => b[0] - a[0] || a[1] - b[1]);
    for (let k = 0; remainder > 0; k = (k + 1) % n, remainder--) floored[order[k][1]]++;
  }
  return floored;
}

const curves = {
  /** Everything to first place. */
  winnerTakeAll: () => [BPS],
  /** The usual podium. */
  podium: () => [5000, 3000, 2000],
  /** Top n split evenly. */
  equalSplit: (n) => normaliseBps(Array(n).fill(1)),
  /**
   * Top n on a geometric decay: each place gets `ratio` times the one above.
   * ratio 0.5 halves each step; 0.8 is much flatter.
   */
  decaying: (n, ratio = 0.6) => {
    if (!(ratio > 0 && ratio < 1)) throw new Error("ratio must be between 0 and 1");
    return normaliseBps(Array.from({ length: n }, (_, i) => Math.pow(ratio, i)));
  },
  /** Arbitrary weights, normalised. [3,2,1] becomes a 50/33.3/16.7 split. */
  weighted: (weights) => normaliseBps(weights),
};

// ---------------------------------------------------------------------------
// RANKING
// ---------------------------------------------------------------------------

/**
 * Rank entries and take the paid places.
 *
 * TIE-BREAKING, stated so it can be argued with: equal scores are separated by
 * whoever got there first, and if two entries somehow carry the same timestamp,
 * by account address ascending. Both are properties of the published data, so a
 * tie resolves the same way for everyone who recomputes it.
 *
 * ONE ACCOUNT, ONE PLACE: an account's best entry is kept and the rest dropped.
 * Without that a single player could occupy the whole podium, which is both a
 * botting hole and a bad leaderboard.
 *
 * @param entries [{ account, score, at }]  at = unix seconds
 * @param opts { highScoreWins = true, places }
 */
/**
 * How a player is identified.
 *
 * A PRIZE board must name payable addresses, so the default checksums and
 * rejects anything else. A DISPLAY board ranks players who may have no wallet
 * at all — most gamers do not — so it passes a plain normaliser instead.
 *
 * Only the identity step is swappable. The ORDERING below is the part the
 * contract tests exercise, and it stays single-sourced so the two cannot drift.
 */
const asAddress = (a) => ethers.getAddress(a);
const asPlayerId = (a) => String(a).trim();

function rankEntries(entries, { highScoreWins = true, places, identity = asAddress } = {}) {
  if (!Number.isInteger(places) || places < 1) throw new Error("places must be a positive integer");

  const best = new Map();
  for (const e of entries) {
    const account = identity(e.account);
    const score = BigInt(e.score);
    const at = Number(e.at);
    if (!Number.isFinite(at)) throw new Error(`entry for ${account} has no usable timestamp`);

    const held = best.get(account);
    if (!held || beats({ score, at }, held, highScoreWins)) best.set(account, { account, score, at });
  }

  const ordered = [...best.values()].sort((a, b) => {
    if (a.score !== b.score) {
      if (highScoreWins) return a.score > b.score ? -1 : 1;
      return a.score < b.score ? -1 : 1;
    }
    if (a.at !== b.at) return a.at - b.at;                  // earlier submission wins
    return a.account.toLowerCase() < b.account.toLowerCase() ? -1 : 1;
  });

  return ordered.slice(0, places).map((e, i) => ({ ...e, rank: i + 1 }));
}

function beats(candidate, held, highScoreWins) {
  if (candidate.score !== held.score) {
    return highScoreWins ? candidate.score > held.score : candidate.score < held.score;
  }
  return candidate.at < held.at;
}

// ---------------------------------------------------------------------------
// SETTLEMENT
// ---------------------------------------------------------------------------

/** Must match LeaderboardPrizePool: keccak(keccak(abi.encode(bytes32,address,uint256))). */
function placeLeaf(boardId, account, rank) {
  const inner = ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(
      ["bytes32", "address", "uint256"],
      [boardId, account, rank]
    )
  );
  return ethers.keccak256(inner);
}

/**
 * @param boardId bytes32
 * @param winners output of rankEntries
 * @returns { root, proofs: Map<address, string[]>, winners }
 */
function buildResults(boardId, winners) {
  if (winners.length === 0) throw new Error("no winners to settle");
  const { root, proofs: byIndex } = buildFromLeaves(
    winners.map((w) => placeLeaf(boardId, w.account, w.rank))
  );
  const proofs = new Map();
  winners.forEach((w, i) => proofs.set(w.account.toLowerCase(), byIndex[i]));
  return { root, proofs, winners };
}

/** What each place is worth, given the pot and the curve the board was created with. */
function payouts(prizePool, shareBps) {
  const pool = BigInt(prizePool);
  const amounts = shareBps.map((bps) => (pool * BigInt(bps)) / BigInt(BPS));
  const distributed = amounts.reduce((a, b) => a + b, 0n);
  return { amounts, distributed, dust: pool - distributed };
}

/**
 * Rebuild a published result from its published entries and check it matches.
 *
 * This is the whole transparency claim in one function: if it returns ok, the
 * operator ranked the entries by the stated rules and nothing else.
 */
function verifyResults(boardId, entries, opts, claimedRoot) {
  const winners = rankEntries(entries, opts);
  const { root } = buildResults(boardId, winners);
  return { ok: root.toLowerCase() === String(claimedRoot).toLowerCase(), root, winners };
}

module.exports = {
  asAddress, asPlayerId,
  BPS, curves, normaliseBps, rankEntries, placeLeaf,
  buildResults, payouts, verifyResults, hashPair,
};
