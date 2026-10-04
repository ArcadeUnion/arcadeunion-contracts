/**
 * Put a directory of files on the chain, and prove afterwards that what came
 * back is byte-for-byte what went up.
 *
 *   CHAINFILES=0x… DIR=~/unfinplants/build/wiki \
 *     npx hardhat run scripts/upload-files.js --network arcadefuji
 *
 * Deploys ChainFiles first if CHAINFILES is not set.
 *
 * WHY IT IS SAFE TO RUN TWICE
 *   Every file's SHA-256 is checked against what is already on chain and
 *   skipped if it matches. An upload interrupted at chunk thirty resumes from
 *   file thirty-one rather than paying for the first thirty again, and a
 *   re-run after no changes costs one eth_call per file.
 *
 *   Chunks themselves are NOT deduplicated. Re-uploading a changed file writes
 *   new chunks and leaves the old ones on chain unreferenced, which is the
 *   price of content that cannot be deleted. It is 200 gas a byte, once.
 *
 * ONE CHUNK PER TRANSACTION
 *   A full 24,575-byte chunk costs about 5,300,000 gas against an 8,000,000
 *   block limit, so two will not fit. writeMany exists for small files, where
 *   batching saves the 21,000 base fee several times over.
 */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { ethers, network } = require("hardhat");
const { assertChain } = require("./assert-chain");

const MAX_CHUNK = 24_575;
/** Leave room under the block limit for the base cost and a little variance. */
const GAS_BUDGET = 6_500_000;

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

const sha = (buf) => "0x" + crypto.createHash("sha256").update(buf).digest("hex");

function walk(dir, base = dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1)) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(full, base));
    // Posix separators: the path is a key read by a browser, not a local path.
    else out.push({ rel: path.relative(base, full).split(path.sep).join("/"), full });
  }
  return out;
}

async function main() {
  const dir = (process.env.DIR || "").replace(/^~/, process.env.HOME);
  if (!dir || !fs.existsSync(dir)) throw new Error("set DIR to the directory to upload");

  const info = await assertChain(network.name);
  console.log(`\n  chain : ${info.network} (${info.chainId}), genesis ${info.genesis.slice(0, 18)}…`);

  const [dep] = await ethers.getSigners();
  const before = await ethers.provider.getBalance(dep.address);
  console.log(`  signer: ${dep.address}  ${ethers.formatEther(before)} ARCU`);

  let cf;
  if (process.env.CHAINFILES) {
    cf = await ethers.getContractAt("ChainFiles", process.env.CHAINFILES);
    console.log(`  store : ${process.env.CHAINFILES} (existing)`);
  } else {
    const admin = process.env.ADMIN || dep.address;
    const F = await ethers.getContractFactory("ChainFiles");
    cf = await F.deploy(admin, dep.address);
    await cf.waitForDeployment();
    console.log(`  store : ${await cf.getAddress()} (NEW, admin ${admin})`);
  }

  const files = walk(dir);
  const totalBytes = files.reduce((n, f) => n + fs.statSync(f.full).size, 0);
  console.log(`  files : ${files.length}, ${totalBytes.toLocaleString("en-GB")} bytes\n`);

  for (const f of files) {
    const buf = fs.readFileSync(f.full);
    const want = sha(buf);

    // Already up, and identical? Then there is nothing to pay for.
    try {
      const cur = await cf.info(f.rel);
      if (cur.sha256Hash === want) {
        console.log(`  = ${f.rel.padEnd(26)} ${String(buf.length).padStart(7)} bytes  unchanged`);
        continue;
      }
    } catch { /* not there yet */ }

    const parts = [];
    for (let i = 0; i < buf.length; i += MAX_CHUNK) parts.push(buf.subarray(i, i + MAX_CHUNK));

    const pointers = [];
    for (let i = 0; i < parts.length; i++) {
      // Batch only while the next chunk still fits the budget; a full-size one
      // never does, so this degrades to one per transaction for big files.
      const batch = [];
      let gas = 25_000;
      while (i < parts.length) {
        const cost = parts[i].length * 216 + 40_000;      // 200 deposit + 16 calldata
        if (batch.length > 0 && gas + cost > GAS_BUDGET) break;
        batch.push(parts[i]); gas += cost; i++;
      }
      i--;
      const r = await (await cf.writeMany(batch)).wait();
      for (const l of r.logs) {
        try {
          const e = cf.interface.parseLog(l);
          if (e && e.name === "ChunkWritten") pointers.push(e.args.pointer);
        } catch { /* not ours */ }
      }
    }

    const type = TYPES[path.extname(f.rel).toLowerCase()] || "application/octet-stream";
    const r = await (await cf.putFile(f.rel, pointers, want, type)).wait();
    console.log(`  + ${f.rel.padEnd(26)} ${String(buf.length).padStart(7)} bytes  `
              + `${String(pointers.length).padStart(2)} chunk(s)  gas ${r.gasUsed.toLocaleString("en-GB")}`);
  }

  // --- prove it, by the same route a browser would take -------------------
  console.log("\n  verifying by eth_getCode, the way the page reads it…");
  let bad = 0;
  for (const f of files) {
    const local = fs.readFileSync(f.full);
    const parts = [];
    for (const p of await cf.chunksOf(f.rel)) {
      const code = await ethers.provider.getCode(p);
      parts.push(Buffer.from(code.slice(4), "hex"));          // drop 0x and the STOP
    }
    const got = Buffer.concat(parts);
    const ok = got.length === local.length && got.equals(local);
    if (!ok) bad++;
    console.log(`  ${ok ? "OK  " : "FAIL"} ${f.rel.padEnd(26)} ${String(got.length).padStart(7)} bytes`);
  }

  const spent = before - await ethers.provider.getBalance(dep.address);
  console.log(`\n  spent : ${ethers.formatEther(spent)} ARCU`);
  console.log(`  store : ${await cf.getAddress()}`);
  console.log(bad === 0 ? "  every file matches, byte for byte\n" : `\n  ${bad} FILE(S) DID NOT MATCH\n`);
  if (bad > 0) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
