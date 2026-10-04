const { expect } = require("chai");
const { ethers } = require("hardhat");

/**
 * The native-ARCU marketplace on the L1.
 *
 * The interesting tests are not "a sale works". They are the ones about money
 * arriving where it should when something is wrong: a stale listing, a revoked
 * approval, a collection that lies about implementing ERC-2981, a seller who
 * cannot receive coin. Every one of those is a path where a buyer could pay and
 * get nothing, so each has a test that says what happens instead.
 */
describe("ArcadeMarketplace", function () {
  const ONE = ethers.parseEther("1");
  const DEAD = "0x000000000000000000000000000000000000dEaD";
  const BURN_BPS = 200n;        // 2%
  const PLATFORM_BPS = 300n;    // 3%

  async function deploy() {
    const [admin, seller, buyer, platform, royalty, other] = await ethers.getSigners();

    const nftFactory = await (await ethers.getContractFactory("GameNFTFactory")).deploy();
    const itemsFactory = await (await ethers.getContractFactory("GameItemsFactory")).deploy();

    const market = await (await ethers.getContractFactory("ArcadeMarketplace")).deploy(
      admin.address, platform.address, BURN_BPS, PLATFORM_BPS,
      await nftFactory.getAddress(), await itemsFactory.getAddress()
    );

    return { market, nftFactory, itemsFactory, admin, seller, buyer, platform, royalty, other };
  }

  // Make a factory NFT collection owned by `owner`, mint one to them, approve.
  async function nftWithToken(nftFactory, market, owner, royalty = [ethers.ZeroAddress, 0n]) {
    const r = await (await nftFactory.createCollection(
      "Pixel Racers Drivers", "DRIVER", "https://pr.example/", 1000n, owner.address, "Pixel Racers",
      royalty
    )).wait();
    const ev = r.logs.map((l) => { try { return nftFactory.interface.parseLog(l); } catch { return null; } })
                     .find((e) => e && e.name === "GameNFTCreated");
    const nft = await ethers.getContractAt("GameNFT", ev.args.collection);
    await nft.connect(owner).mint(owner.address);          // tokenId 1
    await nft.connect(owner).setApprovalForAll(await market.getAddress(), true);
    return nft;
  }

  async function itemsWithStack(itemsFactory, market, owner, amount = 50n) {
    const r = await (await itemsFactory.createCollection(
      "Pixel Racers Parts", "https://pr.example/items/{id}", owner.address, "Pixel Racers"
    )).wait();
    const ev = r.logs.map((l) => { try { return itemsFactory.interface.parseLog(l); } catch { return null; } })
                     .find((e) => e && e.name === "GameItemsCreated");
    const items = await ethers.getContractAt("GameItems1155", ev.args.collection);
    await items.connect(owner).mint(owner.address, 7n, amount);
    await items.connect(owner).setApprovalForAll(await market.getAddress(), true);
    return items;
  }

  // -------------------------------------------------------------------
  describe("configuration", function () {
    it("refuses a fee stack over the cap at construction", async function () {
      const { admin, platform, nftFactory, itemsFactory } = await deploy();
      const F = await ethers.getContractFactory("ArcadeMarketplace");
      await expect(F.deploy(admin.address, platform.address, 600n, 500n,
                            await nftFactory.getAddress(), await itemsFactory.getAddress()))
        .to.be.revertedWithCustomError(F, "FeesTooHigh");
    });

    it("refuses a fee stack over the cap afterwards, and lets admin set one under it", async function () {
      const { market, admin, platform } = await deploy();
      await expect(market.connect(admin).setFees(600n, 500n, platform.address))
        .to.be.revertedWithCustomError(market, "FeesTooHigh");
      await expect(market.connect(admin).setFees(100n, 100n, platform.address))
        .to.emit(market, "FeesSet");
      expect(await market.burnBps()).to.equal(100n);
    });

    it("lets nobody but admin change the fees", async function () {
      const { market, other, platform } = await deploy();
      await expect(market.connect(other).setFees(100n, 100n, platform.address))
        .to.be.revertedWithCustomError(market, "AccessControlUnauthorizedAccount");
    });
  });

  // -------------------------------------------------------------------
  describe("what may be listed", function () {
    it("accepts a factory collection with no admin involvement", async function () {
      const { market, nftFactory, seller } = await deploy();
      const nft = await nftWithToken(nftFactory, market, seller);
      expect(await market.isListable(await nft.getAddress())).to.equal(true);
    });

    it("accepts a factory ERC-1155 collection too", async function () {
      const { market, itemsFactory, seller } = await deploy();
      const items = await itemsWithStack(itemsFactory, market, seller);
      expect(await market.isListable(await items.getAddress())).to.equal(true);
    });

    it("refuses a collection no factory made", async function () {
      const { market, royalty } = await deploy();
      const rogue = await (await ethers.getContractFactory("RoyaltyNFT")).deploy(royalty.address, 500n);
      expect(await market.isListable(await rogue.getAddress())).to.equal(false);
    });

    it("lets admin allow an outside collection", async function () {
      const { market, admin, royalty } = await deploy();
      const outside = await (await ethers.getContractFactory("RoyaltyNFT")).deploy(royalty.address, 500n);
      await market.connect(admin).setAdminAllowed(await outside.getAddress(), true);
      expect(await market.isListable(await outside.getAddress())).to.equal(true);
    });

    it("blocks a factory collection when admin says so — blocking beats provenance", async function () {
      const { market, nftFactory, admin, seller } = await deploy();
      const nft = await nftWithToken(nftFactory, market, seller);
      await market.connect(admin).setAdminBlocked(await nft.getAddress(), true);
      expect(await market.isListable(await nft.getAddress())).to.equal(false);
      await expect(market.connect(seller).list(await nft.getAddress(), 1n, 1n, ONE))
        .to.be.revertedWithCustomError(market, "CollectionNotAllowed");
    });

    it("survives a factory whose lookup reverts", async function () {
      const { market, admin, nftFactory, royalty } = await deploy();
      const boom = await (await ethers.getContractFactory("ExplodingFactory")).deploy();
      await market.connect(admin).setFactories(await boom.getAddress(), await nftFactory.getAddress());
      const any = await (await ethers.getContractFactory("RoyaltyNFT")).deploy(royalty.address, 500n);
      expect(await market.isListable(await any.getAddress())).to.equal(false);   // not a revert
    });
  });

  // -------------------------------------------------------------------
  describe("listing", function () {
    it("lists an ERC-721 and reports it as fillable", async function () {
      const { market, nftFactory, seller } = await deploy();
      const nft = await nftWithToken(nftFactory, market, seller);
      await expect(market.connect(seller).list(await nft.getAddress(), 1n, 1n, ONE))
        .to.emit(market, "Listed");
      expect(await market.isFillable(1n)).to.equal(true);
      const l = await market.listings(1n);
      expect(l.seller).to.equal(seller.address);
      expect(l.amount).to.equal(1n);
      expect(l.kind).to.equal(0n);                 // Kind.ERC721
    });

    it("forces amount to 1 for an ERC-721 even when asked for more", async function () {
      const { market, nftFactory, seller } = await deploy();
      const nft = await nftWithToken(nftFactory, market, seller);
      await market.connect(seller).list(await nft.getAddress(), 1n, 99n, ONE);
      expect((await market.listings(1n)).amount).to.equal(1n);
    });

    it("refuses to list a token the seller does not own", async function () {
      const { market, nftFactory, seller, other } = await deploy();
      const nft = await nftWithToken(nftFactory, market, seller);
      await expect(market.connect(other).list(await nft.getAddress(), 1n, 1n, ONE))
        .to.be.revertedWithCustomError(market, "NotOwner");
    });

    it("refuses to list without an approval, so a listing cannot be undeliverable from birth", async function () {
      const { market, nftFactory, seller } = await deploy();
      const nft = await nftWithToken(nftFactory, market, seller);
      await nft.connect(seller).setApprovalForAll(await market.getAddress(), false);
      await expect(market.connect(seller).list(await nft.getAddress(), 1n, 1n, ONE))
        .to.be.revertedWithCustomError(market, "NotApproved");
    });

    it("refuses a price of zero", async function () {
      const { market, nftFactory, seller } = await deploy();
      const nft = await nftWithToken(nftFactory, market, seller);
      await expect(market.connect(seller).list(await nft.getAddress(), 1n, 1n, 0n))
        .to.be.revertedWithCustomError(market, "PriceZero");
    });

    it("refuses a lot of zero for ERC-1155", async function () {
      const { market, itemsFactory, seller } = await deploy();
      const items = await itemsWithStack(itemsFactory, market, seller);
      await expect(market.connect(seller).list(await items.getAddress(), 7n, 0n, ONE))
        .to.be.revertedWithCustomError(market, "AmountZero");
    });

    it("refuses a lot bigger than the seller holds", async function () {
      const { market, itemsFactory, seller } = await deploy();
      const items = await itemsWithStack(itemsFactory, market, seller, 10n);
      await expect(market.connect(seller).list(await items.getAddress(), 7n, 11n, ONE))
        .to.be.revertedWithCustomError(market, "NotOwner");
    });

    it("refuses something that is neither ERC-721 nor ERC-1155", async function () {
      const { market, admin, seller } = await deploy();
      const thing = await (await ethers.getContractFactory("NotACollection")).deploy();
      await market.connect(admin).setAdminAllowed(await thing.getAddress(), true);
      await expect(market.connect(seller).list(await thing.getAddress(), 1n, 1n, ONE))
        .to.be.revertedWithCustomError(market, "UnsupportedCollection");
    });

    it("lets only the seller cancel", async function () {
      const { market, nftFactory, seller, other } = await deploy();
      const nft = await nftWithToken(nftFactory, market, seller);
      await market.connect(seller).list(await nft.getAddress(), 1n, 1n, ONE);
      await expect(market.connect(other).cancel(1n))
        .to.be.revertedWithCustomError(market, "NotSeller");
      await expect(market.connect(seller).cancel(1n)).to.emit(market, "Cancelled");
      expect(await market.isFillable(1n)).to.equal(false);
    });
  });

  // -------------------------------------------------------------------
  describe("buying", function () {
    it("moves the item, splits the money, and keeps nothing back", async function () {
      const { market, nftFactory, seller, buyer, platform } = await deploy();
      const nft = await nftWithToken(nftFactory, market, seller);
      await market.connect(seller).list(await nft.getAddress(), 1n, 1n, ONE);

      const burn = (ONE * BURN_BPS) / 10_000n;
      const fee = (ONE * PLATFORM_BPS) / 10_000n;
      const toSeller = ONE - burn - fee;           // factory NFT has no ERC-2981

      const before = {
        seller: await ethers.provider.getBalance(seller.address),
        platform: await ethers.provider.getBalance(platform.address),
        dead: await ethers.provider.getBalance(DEAD),
      };

      await expect(market.connect(buyer).buy(1n, { value: ONE }))
        .to.emit(market, "Sold");

      expect(await nft.ownerOf(1n)).to.equal(buyer.address);
      expect(await ethers.provider.getBalance(seller.address) - before.seller).to.equal(toSeller);
      expect(await ethers.provider.getBalance(platform.address) - before.platform).to.equal(fee);
      expect(await ethers.provider.getBalance(DEAD) - before.dead).to.equal(burn);
      expect(await market.totalBurned()).to.equal(burn);

      // The marketplace is not a vault. Nothing may be left in it.
      expect(await ethers.provider.getBalance(await market.getAddress())).to.equal(0n);
    });

    it("quote() says in advance exactly what the sale did", async function () {
      const { market, nftFactory, seller, buyer } = await deploy();
      const nft = await nftWithToken(nftFactory, market, seller);
      await market.connect(seller).list(await nft.getAddress(), 1n, 1n, ONE);

      const q = await market.quote(1n);
      const r = await (await market.connect(buyer).buy(1n, { value: ONE })).wait();
      const sold = r.logs.map((l) => { try { return market.interface.parseLog(l); } catch { return null; } })
                         .find((e) => e && e.name === "Sold");

      expect(q.price).to.equal(sold.args.price);
      expect(q.burned).to.equal(sold.args.burned);
      expect(q.royalty).to.equal(sold.args.royalty);
      expect(q.platform).to.equal(sold.args.platform);
      expect(q.toSeller).to.equal(sold.args.toSeller);
    });

    it("insists on the exact price — under and over both revert", async function () {
      const { market, nftFactory, seller, buyer } = await deploy();
      const nft = await nftWithToken(nftFactory, market, seller);
      await market.connect(seller).list(await nft.getAddress(), 1n, 1n, ONE);

      await expect(market.connect(buyer).buy(1n, { value: ONE - 1n }))
        .to.be.revertedWithCustomError(market, "WrongPayment");
      await expect(market.connect(buyer).buy(1n, { value: ONE + 1n }))
        .to.be.revertedWithCustomError(market, "WrongPayment");
      expect(await nft.ownerOf(1n)).to.equal(seller.address);
    });

    it("refuses to let a seller buy their own listing", async function () {
      const { market, nftFactory, seller } = await deploy();
      const nft = await nftWithToken(nftFactory, market, seller);
      await market.connect(seller).list(await nft.getAddress(), 1n, 1n, ONE);
      await expect(market.connect(seller).buy(1n, { value: ONE }))
        .to.be.revertedWithCustomError(market, "CannotBuyOwnListing");
    });

    it("cannot be bought twice", async function () {
      const { market, nftFactory, seller, buyer, other } = await deploy();
      const nft = await nftWithToken(nftFactory, market, seller);
      await market.connect(seller).list(await nft.getAddress(), 1n, 1n, ONE);
      await market.connect(buyer).buy(1n, { value: ONE });
      await expect(market.connect(other).buy(1n, { value: ONE }))
        .to.be.revertedWithCustomError(market, "NotListed");
    });

    it("refuses a stale listing instead of taking money for an item that moved", async function () {
      const { market, nftFactory, seller, buyer, other } = await deploy();
      const nft = await nftWithToken(nftFactory, market, seller);
      await market.connect(seller).list(await nft.getAddress(), 1n, 1n, ONE);

      await nft.connect(seller).transferFrom(seller.address, other.address, 1n);
      expect(await market.isFillable(1n)).to.equal(false);
      await expect(market.connect(buyer).buy(1n, { value: ONE }))
        .to.be.revertedWithCustomError(market, "NotOwner");
    });

    it("refuses once the approval is revoked", async function () {
      const { market, nftFactory, seller, buyer } = await deploy();
      const nft = await nftWithToken(nftFactory, market, seller);
      await market.connect(seller).list(await nft.getAddress(), 1n, 1n, ONE);

      await nft.connect(seller).setApprovalForAll(await market.getAddress(), false);
      expect(await market.isFillable(1n)).to.equal(false);
      await expect(market.connect(buyer).buy(1n, { value: ONE }))
        .to.be.revertedWithCustomError(market, "NotApproved");
    });

    it("sells an ERC-1155 lot whole", async function () {
      const { market, itemsFactory, seller, buyer } = await deploy();
      const items = await itemsWithStack(itemsFactory, market, seller, 50n);
      await market.connect(seller).list(await items.getAddress(), 7n, 20n, ONE);
      expect((await market.listings(1n)).kind).to.equal(1n);         // Kind.ERC1155

      await market.connect(buyer).buy(1n, { value: ONE });
      expect(await items.balanceOf(buyer.address, 7n)).to.equal(20n);
      expect(await items.balanceOf(seller.address, 7n)).to.equal(30n);
    });

    it("refuses a 1155 lot the seller has since spent down", async function () {
      const { market, itemsFactory, seller, buyer, other } = await deploy();
      const items = await itemsWithStack(itemsFactory, market, seller, 50n);
      await market.connect(seller).list(await items.getAddress(), 7n, 40n, ONE);
      await items.connect(seller).safeTransferFrom(seller.address, other.address, 7n, 20n, "0x");
      await expect(market.connect(buyer).buy(1n, { value: ONE }))
        .to.be.revertedWithCustomError(market, "NotOwner");
    });
  });

  // -------------------------------------------------------------------
  describe("royalties", function () {
    it("pays a creator royalty when the collection implements ERC-2981", async function () {
      const { market, admin, seller, buyer, royalty } = await deploy();
      const nft = await (await ethers.getContractFactory("RoyaltyNFT")).deploy(royalty.address, 400n);
      await market.connect(admin).setAdminAllowed(await nft.getAddress(), true);
      await nft.mint(seller.address);
      await nft.connect(seller).setApprovalForAll(await market.getAddress(), true);
      await market.connect(seller).list(await nft.getAddress(), 1n, 1n, ONE);

      const before = await ethers.provider.getBalance(royalty.address);
      await market.connect(buyer).buy(1n, { value: ONE });
      expect(await ethers.provider.getBalance(royalty.address) - before)
        .to.equal((ONE * 400n) / 10_000n);
      expect(await ethers.provider.getBalance(await market.getAddress())).to.equal(0n);
    });

    it("caps a greedy royalty at whatever room the other fees leave", async function () {
      const { market, admin, seller, buyer, royalty } = await deploy();
      const nft = await (await ethers.getContractFactory("RoyaltyNFT")).deploy(royalty.address, 9_000n);
      await market.connect(admin).setAdminAllowed(await nft.getAddress(), true);
      await nft.mint(seller.address);
      await nft.connect(seller).setApprovalForAll(await market.getAddress(), true);
      await market.connect(seller).list(await nft.getAddress(), 1n, 1n, ONE);

      // Cap is 10% total; burn 2% + platform 3% already spent, so 5% is left.
      const q = await market.quote(1n);
      expect(q.royalty).to.equal((ONE * 500n) / 10_000n);
      expect(q.burned + q.royalty + q.platform).to.equal((ONE * 1_000n) / 10_000n);
      expect(q.toSeller).to.equal(ONE - (ONE * 1_000n) / 10_000n);
    });

    it("pays no royalty, and still completes, when the collection lies about ERC-2981", async function () {
      const { market, admin, seller, buyer } = await deploy();
      const nft = await (await ethers.getContractFactory("BadRoyaltyNFT")).deploy();
      await market.connect(admin).setAdminAllowed(await nft.getAddress(), true);
      await nft.mint(seller.address);
      await nft.connect(seller).setApprovalForAll(await market.getAddress(), true);
      await market.connect(seller).list(await nft.getAddress(), 1n, 1n, ONE);

      expect((await market.quote(1n)).royalty).to.equal(0n);
      await expect(market.connect(buyer).buy(1n, { value: ONE })).to.emit(market, "Sold");
      expect(await nft.ownerOf(1n)).to.equal(buyer.address);
    });

    it("pays a factory collection's creator, end to end", async function () {
      const { market, nftFactory, seller, buyer, royalty } = await deploy();
      const nft = await nftWithToken(nftFactory, market, seller, [royalty.address, 500n]);
      await market.connect(seller).list(await nft.getAddress(), 1n, 1n, ONE);

      const expected = (ONE * 500n) / 10_000n;
      expect((await market.quote(1n)).royalty).to.equal(expected);

      const before = await ethers.provider.getBalance(royalty.address);
      await market.connect(buyer).buy(1n, { value: ONE });
      expect(await ethers.provider.getBalance(royalty.address) - before).to.equal(expected);
      expect(await ethers.provider.getBalance(await market.getAddress())).to.equal(0n);
    });

    it("pays nothing when a factory collection chose no royalty", async function () {
      const { market, nftFactory, seller } = await deploy();
      const nft = await nftWithToken(nftFactory, market, seller);   // born at 0
      await market.connect(seller).list(await nft.getAddress(), 1n, 1n, ONE);
      expect((await market.quote(1n)).royalty).to.equal(0n);
    });
  });

  // -------------------------------------------------------------------
  describe("a seller who cannot be paid", function () {
    it("defers the proceeds rather than failing the sale, and pays on withdraw", async function () {
      const { market, nftFactory, admin, buyer } = await deploy();
      const rejecter = await (await ethers.getContractFactory("RejectsPayment")).deploy();

      // A collection owned by an EOA, with the token handed to the rejecter.
      const [owner] = await ethers.getSigners();
      const r = await (await nftFactory.createCollection(
        "Awkward", "AWK", "https://x.example/", 10n, owner.address, "Awkward",
        [ethers.ZeroAddress, 0n]
      )).wait();
      const ev = r.logs.map((l) => { try { return nftFactory.interface.parseLog(l); } catch { return null; } })
                       .find((e) => e && e.name === "GameNFTCreated");
      const nft = await ethers.getContractAt("GameNFT", ev.args.collection);
      await nft.connect(owner).mint(await rejecter.getAddress());

      await rejecter.approveAll(await nft.getAddress(), await market.getAddress());
      await rejecter.listOn(await market.getAddress(), await nft.getAddress(), 1n, ONE);

      const burn = (ONE * BURN_BPS) / 10_000n;
      const fee = (ONE * PLATFORM_BPS) / 10_000n;
      const toSeller = ONE - burn - fee;

      await expect(market.connect(buyer).buy(1n, { value: ONE }))
        .to.emit(market, "PaymentDeferred")
        .withArgs(await rejecter.getAddress(), toSeller);

      expect(await nft.ownerOf(1n)).to.equal(buyer.address);
      expect(await market.pending(await rejecter.getAddress())).to.equal(toSeller);
      // The money is held, not lost.
      expect(await ethers.provider.getBalance(await market.getAddress())).to.equal(toSeller);

      // Still unable to receive, so a withdraw must revert rather than zero the
      // balance and drop the coin on the floor.
      await expect(rejecter.withdrawFrom(await market.getAddress())).to.be.reverted;
      expect(await market.pending(await rejecter.getAddress())).to.equal(toSeller);

      // Once it can take coin, the held money comes out in full.
      await rejecter.setAccepting(true);
      await rejecter.withdrawFrom(await market.getAddress());
      expect(await market.pending(await rejecter.getAddress())).to.equal(0n);
      expect(await ethers.provider.getBalance(await rejecter.getAddress())).to.equal(toSeller);
      expect(await ethers.provider.getBalance(await market.getAddress())).to.equal(0n);
      void admin;
    });

    it("refuses a withdraw when nothing is owed", async function () {
      const { market, other } = await deploy();
      await expect(market.connect(other).withdraw())
        .to.be.revertedWithCustomError(market, "NothingPending");
    });
  });

  // -------------------------------------------------------------------
  describe("reading the book", function () {
    it("returns only the listings still standing", async function () {
      const { market, nftFactory, seller, buyer } = await deploy();
      const r = await (await nftFactory.createCollection(
        "Many", "MANY", "https://m.example/", 100n, seller.address, "Many",
        [ethers.ZeroAddress, 0n]
      )).wait();
      const ev = r.logs.map((l) => { try { return nftFactory.interface.parseLog(l); } catch { return null; } })
                       .find((e) => e && e.name === "GameNFTCreated");
      const nft = await ethers.getContractAt("GameNFT", ev.args.collection);
      await nft.connect(seller).mintBatch(seller.address, 4n);
      await nft.connect(seller).setApprovalForAll(await market.getAddress(), true);

      for (let i = 1n; i <= 4n; i++) {
        await market.connect(seller).list(await nft.getAddress(), i, 1n, ONE);
      }
      await market.connect(seller).cancel(2n);
      await market.connect(buyer).buy(3n, { value: ONE });

      const { ids } = await market.activeListings(0n, 100n);
      expect(ids.map(Number)).to.deep.equal([1, 4]);
    });

    it("pages without running off the end", async function () {
      const { market, nftFactory, seller } = await deploy();
      const nft = await nftWithToken(nftFactory, market, seller);
      await market.connect(seller).list(await nft.getAddress(), 1n, 1n, ONE);

      expect((await market.activeListings(0n, 1n)).ids.map(Number)).to.deep.equal([1]);
      expect((await market.activeListings(5n, 10n)).ids.length).to.equal(0);
      expect((await market.activeListings(1n, 1_000n)).ids.map(Number)).to.deep.equal([1]);
    });

    it("stops calling a blocked collection fillable", async function () {
      const { market, nftFactory, admin, seller } = await deploy();
      const nft = await nftWithToken(nftFactory, market, seller);
      await market.connect(seller).list(await nft.getAddress(), 1n, 1n, ONE);
      expect(await market.isFillable(1n)).to.equal(true);
      await market.connect(admin).setAdminBlocked(await nft.getAddress(), true);
      expect(await market.isFillable(1n)).to.equal(false);
    });
  });
});
