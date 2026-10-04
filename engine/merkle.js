/**
 * Minimal Merkle tree matching RewardDistributor + OpenZeppelin's MerkleProof.
 *
 * Two details must match exactly or proofs fail:
 *   1. Leaves are DOUBLE hashed: keccak(keccak(abi.encode(addr, locked, unlocked)))
 *   2. Internal pairs are hashed COMMUTATIVELY — sort the two hashes first.
 *      OZ's verify() does this, so the builder must too.
 */
const { ethers } = require("ethers");

function leafHash(account, locked, unlocked) {
  const inner = ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(
      ["address", "uint256", "uint256"],
      [account, locked, unlocked]
    )
  );
  return ethers.keccak256(inner);
}

function hashPair(a, b) {
  return BigInt(a) < BigInt(b)
    ? ethers.keccak256(ethers.concat([a, b]))
    : ethers.keccak256(ethers.concat([b, a]));
}

/**
 * @param entries [{ account, locked, unlocked }]
 * @returns { root, proofs: Map<address, string[]>, leaves }
 */
/**
 * Build a tree over ALREADY-HASHED leaves.
 *
 * Split out from buildTree so other leaf shapes (leaderboard placings, for one)
 * get the same layer and proof logic rather than a second copy of it that can
 * drift out of step with the contract.
 *
 * @param leafHashes bytes32[]
 * @returns { root, proofs: string[][], layers }
 */
function buildFromLeaves(leafHashes) {
  if (leafHashes.length === 0) throw new Error("empty tree");

  const layers = [leafHashes.slice()];
  while (layers[layers.length - 1].length > 1) {
    const prev = layers[layers.length - 1];
    const next = [];
    for (let i = 0; i < prev.length; i += 2) {
      // odd node is promoted unchanged, matching the usual convention
      next.push(i + 1 < prev.length ? hashPair(prev[i], prev[i + 1]) : prev[i]);
    }
    layers.push(next);
  }

  const proofs = leafHashes.map((_, index) => {
    const proof = [];
    let idx = index;
    for (let l = 0; l < layers.length - 1; l++) {
      const sibling = idx % 2 === 0 ? idx + 1 : idx - 1;
      if (sibling < layers[l].length) proof.push(layers[l][sibling]);
      idx = Math.floor(idx / 2);
    }
    return proof;
  });

  return { root: layers[layers.length - 1][0], proofs, layers };
}

/**
 * @param entries [{ account, locked, unlocked }]
 * @returns { root, proofs: Map<address, string[]>, leaves }
 */
function buildTree(entries) {
  if (entries.length === 0) throw new Error("empty tree");

  const leaves = entries.map((e) => ({
    ...e,
    hash: leafHash(e.account, e.locked, e.unlocked),
  }));

  const { root, proofs: byIndex } = buildFromLeaves(leaves.map((l) => l.hash));

  const proofs = new Map();
  leaves.forEach((leaf, i) => proofs.set(leaf.account.toLowerCase(), byIndex[i]));

  return { root, proofs, leaves };
}

module.exports = { buildTree, buildFromLeaves, leafHash, hashPair };
