const { expect } = require("chai");
const { ethers } = require("hardhat");
const crypto = require("crypto");

/**
 * Files stored as contract code.
 *
 * The tests that matter are the ones about the bytes coming back EXACTLY as
 * they went in — a file store that is off by one byte is worse than none,
 * because it fails silently and only on the content nobody checked. So the
 * round trips here compare full buffers, not lengths, and the awkward sizes
 * (one byte, exactly the chunk limit, one over) each get their own case.
 */
describe("ChainFiles", function () {
  const sha = (buf) => "0x" + crypto.createHash("sha256").update(buf).digest("hex");
  const MAX = 24_575;

  async function deploy() {
    const [admin, writer, other] = await ethers.getSigners();
    const F = await ethers.getContractFactory("ChainFiles");
    const cf = await F.deploy(admin.address, writer.address);
    return { cf, admin, writer, other };
  }

  /** Put a whole buffer up, chunking it the way the upload script does. */
  async function put(cf, writer, path, buf, type = "text/plain", size = MAX) {
    const chunks = [];
    for (let i = 0; i < buf.length; i += size) chunks.push(buf.subarray(i, i + size));
    const ptrs = [];
    for (const c of chunks) {
      const r = await (await cf.connect(writer).writeMany([c])).wait();
      const ev = r.logs.map((l) => { try { return cf.interface.parseLog(l); } catch { return null; } })
                       .filter((e) => e && e.name === "ChunkWritten");
      ptrs.push(...ev.map((e) => e.args.pointer));
    }
    await cf.connect(writer).putFile(path, ptrs, sha(buf), type);
    return ptrs;
  }

  // -------------------------------------------------------------------
  describe("a chunk is its own contract", function () {
    it("stores the data as code behind a STOP byte", async function () {
      const { cf, writer } = await deploy();
      const data = Buffer.from("the bytes, not a link to them");
      const r = await (await cf.connect(writer).writeMany([data])).wait();
      const ev = r.logs.map((l) => { try { return cf.interface.parseLog(l); } catch { return null; } })
                       .find((e) => e && e.name === "ChunkWritten");

      const code = await ethers.provider.getCode(ev.args.pointer);
      // A leading 00 so the chunk can never be executed by calling it.
      expect(code.slice(0, 4)).to.equal("0x00");
      expect(Buffer.from(code.slice(4), "hex")).to.deep.equal(data);
      expect(ev.args.size).to.equal(BigInt(data.length));
    });

    it("refuses a chunk over the EVM's code limit", async function () {
      const { cf, writer } = await deploy();
      await expect(cf.connect(writer).writeMany([Buffer.alloc(MAX + 1, 7)]))
        .to.be.revertedWithCustomError(cf, "ChunkTooBig");
    });

    it("accepts a chunk of exactly the limit", async function () {
      const { cf, writer } = await deploy();
      const buf = crypto.randomBytes(MAX);
      await put(cf, writer, "max.bin", buf, "application/octet-stream");
      expect(Buffer.from((await cf.read("max.bin")).slice(2), "hex")).to.deep.equal(buf);
    });

    it("refuses an empty chunk", async function () {
      const { cf, writer } = await deploy();
      await expect(cf.connect(writer).writeMany([Buffer.alloc(0)]))
        .to.be.revertedWithCustomError(cf, "EmptyFile");
    });
  });

  // -------------------------------------------------------------------
  describe("round trips", function () {
    it("returns a single byte unchanged", async function () {
      const { cf, writer } = await deploy();
      const buf = Buffer.from([0x00]);          // the byte most likely to be eaten
      await put(cf, writer, "one.bin", buf);
      expect(Buffer.from((await cf.read("one.bin")).slice(2), "hex")).to.deep.equal(buf);
    });

    it("returns a file spanning many chunks unchanged, byte for byte", async function () {
      const { cf, writer } = await deploy();
      const buf = crypto.randomBytes(MAX * 3 + 1234);     // deliberately not a round number
      await put(cf, writer, "art/splash.png", buf, "image/png");
      const back = Buffer.from((await cf.read("art/splash.png")).slice(2), "hex");
      expect(back.length).to.equal(buf.length);
      expect(back).to.deep.equal(buf);
    });

    it("reassembles from eth_getCode the way the browser does", async function () {
      const { cf, writer } = await deploy();
      const buf = crypto.randomBytes(MAX * 2 + 99);
      await put(cf, writer, "page.html", buf, "text/html");

      const parts = [];
      for (const p of await cf.chunksOf("page.html")) {
        const code = await ethers.provider.getCode(p);
        parts.push(Buffer.from(code.slice(4), "hex"));    // drop 0x and the STOP
      }
      expect(Buffer.concat(parts)).to.deep.equal(buf);
    });
  });

  // -------------------------------------------------------------------
  describe("the hash is checked, not trusted", function () {
    it("REFUSES A FILE WHOSE CHUNKS DO NOT HASH TO WHAT WAS DECLARED", async function () {
      const { cf, writer } = await deploy();
      const buf = Buffer.from("honest bytes");
      const r = await (await cf.connect(writer).writeMany([buf])).wait();
      const ptr = r.logs.map((l) => { try { return cf.interface.parseLog(l); } catch { return null; } })
                        .find((e) => e && e.name === "ChunkWritten").args.pointer;

      await expect(cf.connect(writer).putFile("x", [ptr], sha(Buffer.from("different")), "text/plain"))
        .to.be.revertedWithCustomError(cf, "HashMismatch");
    });

    it("stores a hash the chain computed, and it matches SHA-256 off chain", async function () {
      const { cf, writer } = await deploy();
      const buf = crypto.randomBytes(5000);
      await put(cf, writer, "f.bin", buf);
      expect((await cf.info("f.bin")).sha256Hash).to.equal(sha(buf));
    });

    it("notices chunks given in the wrong order", async function () {
      const { cf, writer } = await deploy();
      const buf = crypto.randomBytes(MAX * 2);
      const a = buf.subarray(0, MAX), b = buf.subarray(MAX);
      const ptrs = [];
      for (const c of [a, b]) {
        const r = await (await cf.connect(writer).writeMany([c])).wait();
        ptrs.push(r.logs.map((l) => { try { return cf.interface.parseLog(l); } catch { return null; } })
                        .find((e) => e && e.name === "ChunkWritten").args.pointer);
      }
      // Swapped. Same bytes, different file, and the hash is what catches it.
      await expect(cf.connect(writer).putFile("f", [ptrs[1], ptrs[0]], sha(buf), "x"))
        .to.be.revertedWithCustomError(cf, "HashMismatch");
      await cf.connect(writer).putFile("f", ptrs, sha(buf), "x");   // right way round
    });

    it("refuses a pointer with no code behind it", async function () {
      const { cf, writer, other } = await deploy();
      await expect(cf.connect(writer).putFile("f", [other.address], sha(Buffer.alloc(0)), "x"))
        .to.be.revertedWithCustomError(cf, "ChunkDeployFailed");
    });
  });

  // -------------------------------------------------------------------
  describe("the manifest", function () {
    it("lists each path once, however often it is rewritten", async function () {
      const { cf, writer } = await deploy();
      await put(cf, writer, "index.html", Buffer.from("v1"), "text/html");
      await put(cf, writer, "art/a.png", Buffer.from("a"), "image/png");
      await put(cf, writer, "index.html", Buffer.from("v2 is longer"), "text/html");

      expect(await cf.fileCount()).to.equal(2n);
      expect(await cf.allPaths()).to.deep.equal(["index.html", "art/a.png"]);
      expect(Buffer.from((await cf.read("index.html")).slice(2), "hex").toString()).to.equal("v2 is longer");
      expect((await cf.info("index.html")).size).to.equal(12n);
    });

    it("keeps the content type, which is what lets a browser render it", async function () {
      const { cf, writer } = await deploy();
      await put(cf, writer, "art/a.png", Buffer.from("png bytes"), "image/png");
      expect((await cf.info("art/a.png")).contentType).to.equal("image/png");
    });

    it("says so plainly when a path was never written", async function () {
      const { cf } = await deploy();
      await expect(cf.info("nope.html")).to.be.revertedWithCustomError(cf, "NoSuchFile");
      await expect(cf.chunksOf("nope.html")).to.be.revertedWithCustomError(cf, "NoSuchFile");
      await expect(cf.read("nope.html")).to.be.revertedWithCustomError(cf, "NoSuchFile");
    });

    it("refuses an empty path", async function () {
      const { cf, writer } = await deploy();
      const r = await (await cf.connect(writer).writeMany([Buffer.from("x")])).wait();
      const ptr = r.logs.map((l) => { try { return cf.interface.parseLog(l); } catch { return null; } })
                        .find((e) => e && e.name === "ChunkWritten").args.pointer;
      await expect(cf.connect(writer).putFile("", [ptr], sha(Buffer.from("x")), "t"))
        .to.be.revertedWithCustomError(cf, "EmptyPath");
    });
  });

  // -------------------------------------------------------------------
  describe("who may write", function () {
    it("lets nobody without the role write anything", async function () {
      const { cf, other } = await deploy();
      await expect(cf.connect(other).writeMany([Buffer.from("x")]))
        .to.be.revertedWithCustomError(cf, "AccessControlUnauthorizedAccount");
      await expect(cf.connect(other).putFile("f", [other.address], ethers.ZeroHash, "t"))
        .to.be.revertedWithCustomError(cf, "AccessControlUnauthorizedAccount");
    });

    it("lets the hardware admin take the upload key's role away afterwards", async function () {
      const { cf, admin, writer } = await deploy();
      await put(cf, writer, "a", Buffer.from("done"), "t");
      await cf.connect(admin).revokeRole(await cf.WRITER_ROLE(), writer.address);
      await expect(cf.connect(writer).writeMany([Buffer.from("more")]))
        .to.be.revertedWithCustomError(cf, "AccessControlUnauthorizedAccount");
      // What was written stays readable.
      expect(Buffer.from((await cf.read("a")).slice(2), "hex").toString()).to.equal("done");
    });

    it("FREEZING IS ONE WAY — not even the admin can write afterwards", async function () {
      const { cf, admin, writer } = await deploy();
      await put(cf, writer, "a", Buffer.from("final"), "t");
      await expect(cf.connect(admin).freeze()).to.emit(cf, "Frozen");

      await cf.connect(admin).grantRole(await cf.WRITER_ROLE(), admin.address);
      await expect(cf.connect(admin).writeMany([Buffer.from("x")]))
        .to.be.revertedWithCustomError(cf, "IsFrozen");
      await expect(cf.connect(writer).putFile("a", [admin.address], ethers.ZeroHash, "t"))
        .to.be.revertedWithCustomError(cf, "IsFrozen");

      expect(cf.interface.fragments.some((f) => /unfreeze|thaw/i.test(f.name || ""))).to.equal(false);
      expect(Buffer.from((await cf.read("a")).slice(2), "hex").toString()).to.equal("final");
    });

    it("only the admin can freeze", async function () {
      const { cf, writer } = await deploy();
      await expect(cf.connect(writer).freeze())
        .to.be.revertedWithCustomError(cf, "AccessControlUnauthorizedAccount");
    });
  });
});
