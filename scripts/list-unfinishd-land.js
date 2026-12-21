/**
 * Put the ten Saltmarch land plots on the Arcade Union marketplace.
 *
 * WHAT THIS IS
 *   A shopfront for testing, not the real deeds. The permanent deed ids live in
 *   `origin` in the source file and have nowhere to go on a GameNFT — they ride
 *   in marketplace metadata only, which is a layer that can be rewritten with a
 *   signature. GameItems is the real path and is deliberately NOT this script.
 *
 * USAGE
 *   DRY=1 npx hardhat run scripts/list-unfinishd-land.js --network arcadefuji
 *   PRICE_ARCU=1 npx hardhat run scripts/list-unfinishd-land.js --network arcadefuji
 *
 *   PRICE_ARCU has no default on purpose. Settlement is native ARCU that only a
 *   faucet hands out, so nobody can buy these, and a number invented here could
 *   be read later as a valuation. Somebody has to choose it deliberately.
 *
 * WHAT IT WILL NOT DO
 *   freezeMetadata. It is the one irreversible thing in reach here and there is
 *   no reason to touch it for a test. baseURI 404s today and setBaseURI is
 *   onlyOwner, so it stays correctable.
 */
const fs = require("node:fs");
const { ethers, network } = require("hardhat");
const { assertChain } = require("./assert-chain");

const BODIES = process.env.BODIES
  || "/Users/stuartheathcote/Fantasy Lands/build/deeds/post_bodies.json";
const API = process.env.API || "https://arcadeunion.com/api";
const DRY = process.env.DRY === "1";

const FACTORY = {
  arcadefuji:    "0x42c91b87D53032c08a2BF732597734C559e6B6b5",
  arcademainnet: "0xb1EACCf0233Adef6BF796348CF61E093c1F8f0Af",
};
const MARKET = {
  arcadefuji:    "0xC5c860b6a6DCE412aEabf3643Fc31c896324419E",
  arcademainnet: "0xC47dC122687FD6879ad0A4F7d1F8Ffb8d3CA64E6",
};

const COLLECTION = {
  name: "The Unfinish'd Land",
  symbol: "UNLAND",
  baseURI: "https://theunfinishd.world/deeds/gamenft/",
  maxSupply: 100n,            // Saltmarch is 100 parcels; room for the region, no more
  gameName: "The Unfinish'd",
  royaltyBps: 0n,             // a test shopfront earns nobody anything
};

/** POST one token's metadata. Returns true on success, and says why on failure. */
async function postMetadata({ collection, tokenId, body, signer }) {
  /*
   * The per-plot page, derived from the parcel rather than read from the file.
   * The slug is mechanical — parcel [-1,4] is plot_-1_4 — and deriving it means
   * the link cannot drift from the coordinates the rest of the row describes.
   * Only used when EXTERNAL_URL_BASE is set, and every URL is checked live
   * before any of them is posted.
   */
  const post = { ...body.post };
  if (process.env.EXTERNAL_URL_BASE && Array.isArray(body.parcel)) {
    post.external_url =
      `${process.env.EXTERNAL_URL_BASE.replace(/\/$/, "")}/plot_${body.parcel[0]}_${body.parcel[1]}.html`;
  }

  const at = Date.now();
  const msg = ["ArcadeUnion item metadata",
               `collection: ${collection.toLowerCase()}`,
               `token: ${tokenId}`,
               `owner: ${signer.address.toLowerCase()}`,
               `at: ${at}`].join("\n");
  const signature = await signer.signMessage(msg);
  const res = await fetch(`${API}/market/metadata`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...post, collection, tokenId: tokenId.toString(),
                           standard: "erc721", at, signature }),
  });
  const out = await res.json().catch(() => ({}));
  console.log(`  metadata #${tokenId}: ${res.ok ? "ok " + (out.image ?? "") : "FAILED " + (out.error ?? res.status)}`);
  return res.ok;
}

async function main() {
  const net = network.name;
  const info = await assertChain(net);           // genesis hash, not chainId — 242424 is shared
  console.log(`\n  chain   : ${info.network}, chainId ${info.chainId}`);
  console.log(`  genesis : ${info.genesis}`);

  const factory = FACTORY[net], market = MARKET[net];
  if (!factory || !market) throw new Error(`no factory/marketplace recorded for "${net}"`);

  const price = process.env.PRICE_ARCU;
  const listing = !DRY && process.env.METADATA_ONLY !== "1";
  if (!price && listing) throw new Error("set PRICE_ARCU — there is deliberately no default");
  const priceWei = price ? ethers.parseEther(price) : 0n;

  const doc = JSON.parse(fs.readFileSync(BODIES, "utf8"));
  const bodies = doc.bodies;
  if (!Array.isArray(bodies) || bodies.length === 0) throw new Error("no bodies in that file");
  if (BigInt(bodies.length) > COLLECTION.maxSupply) throw new Error("more bodies than maxSupply");

  const [signer] = await ethers.getSigners();
  const bal = await ethers.provider.getBalance(signer.address);
  console.log(`  minter  : ${signer.address}  ${ethers.formatEther(bal)} ARCU`);
  console.log(`  plots   : ${bodies.length}`);
  console.log(`  price   : ${price ? price + " ARCU each" : "(dry run — unset)"}\n`);
  if (bal === 0n) throw new Error("minter has no ARCU for gas");

  /*
   * Re-post metadata for a collection that already exists, without minting
   * anything again. The first live run lost all ten POSTs to a missing import
   * on the server, and re-minting to recover from that would have been absurd —
   * the tokens were fine, only the describing failed.
   *
   *   COLLECTION=0x.. METADATA_ONLY=1 npx hardhat run ... --network arcadefuji
   */
  if (process.env.METADATA_ONLY === "1") {
    const collection = process.env.COLLECTION;
    if (!collection) throw new Error("METADATA_ONLY needs COLLECTION=0x..");
    const nft = await ethers.getContractAt("GameNFT", collection);
    let ok = 0;
    for (const body of bodies) {
      const tokenId = BigInt(body.token_id);
      const holder = await nft.ownerOf(tokenId);
      if (holder.toLowerCase() !== signer.address.toLowerCase()) {
        console.log(`  #${tokenId}: owned by ${holder}, not the signer — skipped`);
        continue;
      }
      if (await postMetadata({ collection, tokenId, body, signer })) ok++;
    }
    console.log(`\n  ${ok}/${bodies.length} described.`);
    return;
  }

  if (DRY) {
    for (const b of bodies) {
      console.log(`    would mint #${String(b.token_id).padStart(2)} -> parcel ${JSON.stringify(b.parcel)}  ${b.post.name}`);
    }
    console.log("\n  DRY=1 — nothing sent.");
    return;
  }

  // 1. the collection. createCollection has no modifier, and a GameNFT it makes
  //    passes isListable through _fromFactory, so no admin call is needed.
  const f = await ethers.getContractAt("GameNFTFactory", factory);
  const tx = await f.createCollection(
    COLLECTION.name, COLLECTION.symbol, COLLECTION.baseURI, COLLECTION.maxSupply,
    signer.address, COLLECTION.gameName,
    { receiver: signer.address, bps: COLLECTION.royaltyBps });
  const rc = await tx.wait();
  const ev = rc.logs.map((l) => { try { return f.interface.parseLog(l); } catch { return null; } })
                    .find((e) => e && e.name === "GameNFTCreated");
  const collection = ev.args[0];
  console.log(`  collection: ${collection}`);

  const nft = await ethers.getContractAt("GameNFT", collection);

  // 2. Mint ONE AT A TIME and record the id the chain actually returned.
  //    mintBatch would land 1..10 in array order, but a slip there pairs every
  //    picture with the wrong ground and nothing on either side would notice.
  //    Reading the id back costs a little gas and removes the failure mode.
  const minted = [];
  for (const b of bodies) {
    const r = await (await nft.mint(signer.address)).wait();
    const m = r.logs.map((l) => { try { return nft.interface.parseLog(l); } catch { return null; } })
                    .find((e) => e && e.name === "Transfer");
    const tokenId = m.args[2];
    minted.push({ tokenId, body: b });
    const expected = BigInt(b.token_id);
    const flag = tokenId === expected ? "" : `  <-- EXPECTED ${expected}, metadata assumed otherwise`;
    console.log(`  minted #${tokenId} -> parcel ${JSON.stringify(b.parcel)}${flag}`);
  }

  // 3. Metadata. Posted after minting because the endpoint checks ownerOf.
  for (const { tokenId, body } of minted) {
    await postMetadata({ collection, tokenId, body, signer });
  }

  // 4. List. One approval for the collection, then a listing per token.
  await (await nft.setApprovalForAll(market, true)).wait();
  const mk = await ethers.getContractAt("ArcadeMarketplace", market);
  for (const { tokenId, body } of minted) {
    const r = await (await mk.list(collection, tokenId, 1, priceWei)).wait();
    const e = r.logs.map((l) => { try { return mk.interface.parseLog(l); } catch { return null; } })
                    .find((x) => x && x.name === "Listed");
    console.log(`  listed  #${tokenId} as listing ${e.args[0]}  parcel ${JSON.stringify(body.parcel)}`);
  }

  console.log(`\n  done. collection ${collection}, ${minted.length} plots listed at ${price} ARCU.`);
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
