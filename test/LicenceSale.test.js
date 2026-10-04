const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const ARCU = (n) => ethers.parseEther(n.toString());
const USDC = (n) => ethers.parseUnits(n.toString(), 6);   // SIX decimals

async function deploy() {
  const [deployer, admin, treasury, ops, alice, bob] = await ethers.getSigners();

  const Token = await ethers.getContractFactory("ArcadeUnionToken");
  const arcu = await Token.deploy(treasury.address, admin.address);

  const Usdc = await ethers.getContractFactory("USDCARC");
  const usdc = await Usdc.deploy();

  const Lic = await ethers.getContractFactory("FounderNodeLicence");
  const licence = await Lic.deploy(admin.address, "https://arcadeunion.com/licence/");

  const Sale = await ethers.getContractFactory("LicenceSale");
  const sale = await Sale.deploy(await licence.getAddress(), await arcu.getAddress(),
    await usdc.getAddress(), treasury.address, ops.address, admin.address);

  await licence.connect(admin).grantRole(await licence.MINTER_ROLE(), await sale.getAddress());

  // fund buyers
  await usdc.mint(alice.address, USDC(50_000_000));
  await usdc.mint(bob.address, USDC(50_000_000));
  await usdc.connect(alice).approve(await sale.getAddress(), ethers.MaxUint256);
  await usdc.connect(bob).approve(await sale.getAddress(), ethers.MaxUint256);
  await arcu.connect(treasury).transfer(alice.address, ARCU(500_000_000));
  await arcu.connect(alice).approve(await sale.getAddress(), ethers.MaxUint256);

  return { arcu, usdc, licence, sale, deployer, admin, treasury, ops, alice, bob };
}

// buy in MAX_PER_TX chunks
async function buyMany(sale, who, qty) {
  let left = qty;
  while (left > 0) {
    const n = Math.min(left, 200);
    const [u, a] = await sale.quote(n);
    await sale.connect(who).buy(n, u, a);
    left -= n;
  }
}

describe("Price ladder", function () {
  it("reproduces the spec's verification vector exactly", async () => {
    const { sale } = await deploy();
    const vector = [[0, 60], [99, 60], [100, 70], [999, 150], [1000, 200],
                    [1099, 200], [4999, 2150], [5000, 2250], [9999, 7150], [11999, 9150]];
    for (const [sold, price] of vector) {
      expect(await sale.priceUSD(sold)).to.equal(BigInt(price));
    }
  });

  // The reserve was cut from 2,000 to 500, so 11,500 are offered, not 10,000.
  // econ.py was updated at the time and reports $40.1M; this test's name was not,
  // and claimed the 10,000 figure was the sale total. Both totals are kept: the
  // first is a fixed checkpoint on the ladder, the second is what the sale raises.
  it("totals $28,305,000 across the first 10,000 licences", async () => {
    const { sale } = await deploy();
    let total = 0n;
    for (let t = 0; t < 100; t++) total += (await sale.priceUSD(t * 100)) * 100n;
    expect(total).to.equal(28_305_000n);
  });

  it("totals $40,230,000 across the 11,500 actually offered", async () => {
    const { sale, licence } = await deploy();
    expect(await licence.SALE_SUPPLY()).to.equal(11_500n);
    let total = 0n;
    for (let t = 0; t < 115; t++) total += (await sale.priceUSD(t * 100)) * 100n;
    expect(total).to.equal(40_230_000n);           // $60 start, +$10 on every licence
  });

  it("totals $44,705,000 across all 12,000", async () => {
    const { sale } = await deploy();
    let total = 0n;
    for (let t = 0; t < 120; t++) total += (await sale.priceUSD(t * 100)) * 100n;
    expect(total).to.equal(44_705_000n);
  });

  it("steps at exactly the right boundaries", async () => {
    const { sale } = await deploy();
    expect(await sale.priceUSD(99)).to.equal(60n);
    expect(await sale.priceUSD(100)).to.equal(70n);   // first $10 step
    expect(await sale.priceUSD(999)).to.equal(150n);
    expect(await sale.priceUSD(1000)).to.equal(200n); // band 1 -> 2, a $50 step
    expect(await sale.priceUSD(4999)).to.equal(2150n);
    expect(await sale.priceUSD(5000)).to.equal(2250n);// band 2 -> 3, a $100 step
  });
});

describe("Quoting", function () {
  it("prices a single licence at the current rung", async () => {
    const { sale } = await deploy();
    const [usdc, arcu, total] = await sale.quote(1);
    expect(total).to.equal(USDC(60));
    expect(usdc).to.equal(USDC(60));
    expect(arcu).to.equal(0n);                       // no ARCU before licence 2,001
  });

  it("walks tranche boundaries mid-purchase", async () => {
    const { sale, alice } = await deploy();
    await buyMany(sale, alice, 50);                  // 50 sold, still $60 each
    const [, , total] = await sale.quote(100);       // 50 at $60, then 50 at $70
    expect(total).to.equal(USDC(50 * 60 + 50 * 70));
  });

  it("a 100-licence buy from cold costs exactly $6,000", async () => {
    const { sale } = await deploy();
    const [usdc, , total] = await sale.quote(100);
    expect(total).to.equal(USDC(6000));
    expect(usdc).to.equal(USDC(6000));
  });
});

describe("Payment split", function () {
  it("takes only USDC for the first 2,000 licences", async () => {
    const { sale, usdc, arcu, alice } = await deploy();
    const before = await arcu.totalSupply();
    await buyMany(sale, alice, 100);
    expect(await sale.totalArcuBurned()).to.equal(0n);
    expect(await arcu.totalSupply()).to.equal(before);   // nothing burned
    expect(await usdc.balanceOf(await sale.getAddress())).to.equal(USDC(6000));
  });

  it("takes 50/50 beyond 2,000 and BURNS the ARCU", async () => {
    const { sale, arcu, admin, alice } = await deploy();
    await sale.connect(admin).setArcuPerUsd(ARCU(1000));   // $0.001 per ARCU

    await buyMany(sale, alice, 2000);                      // exhaust the USDC-only band
    expect(await sale.totalSold()).to.equal(2000n);

    const [usdcDue, arcuDue, total] = await sale.quote(10);
    expect(total).to.equal(USDC(10 * 700));                // $700 at 2,000 sold
    expect(usdcDue).to.equal(USDC(10 * 350));              // half
    expect(arcuDue).to.equal(ARCU(3_500_000));             // $3,500 at $0.001 = 3.5M ARCU

    const supplyBefore = await arcu.totalSupply();
    await sale.connect(alice).buy(10, usdcDue, arcuDue);
    const supplyAfter = await arcu.totalSupply();

    expect(supplyBefore - supplyAfter).to.equal(arcuDue);  // supply actually FELL
    expect(await sale.totalArcuBurned()).to.equal(arcuDue);
    expect(await arcu.balanceOf(await sale.getAddress())).to.equal(0n); // not held
  });

  it("splits correctly for a purchase straddling licence 2,000", async () => {
    const { sale, admin, alice } = await deploy();
    await sale.connect(admin).setArcuPerUsd(ARCU(1000));
    await buyMany(sale, alice, 1990);

    const [usdcDue, arcuDue, total] = await sale.quote(20); // 10 below, 10 above
    const below = 10 * 650;                                 // $650 at 1,990 sold
    const above = 10 * 700;                                 // $700 at 2,000 sold
    expect(total).to.equal(USDC(below + above));
    expect(usdcDue).to.equal(USDC(below + above / 2));       // all of below, half of above
    expect(arcuDue).to.equal(ARCU((above / 2) * 1000));
  });

  it("REGRESSION: no free 50% discount when arcuPerUsd is unset", async () => {
    // The first version of buy() guarded on `arcuDue > 0`. With arcuPerUsd at
    // zero, arcuDue also computes to zero, so the guard never fired and a buyer
    // past licence 2,000 paid only the USDC half and burned nothing — a silent
    // half-price sale. The guard now keys off the USD value owed in ARCU.
    const { sale, arcu, alice } = await deploy();
    await buyMany(sale, alice, 2000);
    expect(await sale.arcuPerUsd()).to.equal(0n);

    const [usdcDue, arcuDue, total, arcuValueUsd6] = await sale.quote(1);
    expect(arcuDue).to.equal(0n);                     // nothing computable...
    expect(arcuValueUsd6).to.equal(USDC(350));        // ...but $350 IS owed in ARCU
    expect(usdcDue).to.equal(total - arcuValueUsd6);  // USDC alone is only half

    const supplyBefore = await arcu.totalSupply();
    await expect(sale.connect(alice).buy(1, ethers.MaxUint256, ethers.MaxUint256))
      .to.be.revertedWithCustomError(sale, "ArcuPriceNotSet");
    expect(await sale.totalSold()).to.equal(2000n);   // no licence escaped
    expect(await arcu.totalSupply()).to.equal(supplyBefore);
  });

  it("handles the 6-vs-18 decimal boundary without error", async () => {
    const { sale, usdc, admin, alice } = await deploy();
    await sale.connect(admin).setArcuPerUsd(ARCU(1000));
    await buyMany(sale, alice, 2000);
    const [usdcDue, arcuDue] = await sale.quote(1);
    // $700 licence: $350 in USDC (6dp) and $350 of ARCU (18dp)
    expect(usdcDue).to.equal(350_000_000n);            // 350 * 1e6
    expect(arcuDue).to.equal(350_000n * 10n ** 18n);   // 350,000 ARCU
  });
});

describe("Slippage and limits", function () {
  it("reverts if the ladder steps up past the buyer's limit", async () => {
    const { sale, alice, bob } = await deploy();
    const [usdcDue] = await sale.quote(50);
    await buyMany(sale, bob, 100);                  // price moves under alice
    await expect(sale.connect(alice).buy(50, usdcDue, 0))
      .to.be.revertedWithCustomError(sale, "SlippageExceeded");
  });

  it("caps quantity per transaction", async () => {
    const { sale, alice } = await deploy();
    await expect(sale.connect(alice).buy(201, ethers.MaxUint256, ethers.MaxUint256))
      .to.be.revertedWithCustomError(sale, "TooManyPerTx");
    // exactly at the cap must still work
    const [u] = await sale.quote(200);
    await sale.connect(alice).buy(200, u, 0);
    expect(await sale.totalSold()).to.equal(200n);
  });

  it("rejects a zero-quantity purchase", async () => {
    const { sale, alice } = await deploy();
    await expect(sale.connect(alice).buy(0, ethers.MaxUint256, ethers.MaxUint256))
      .to.be.revertedWithCustomError(sale, "ZeroQuantity");
  });
});

describe("ARCU price controls", function () {
  it("cannot move more than 20% in one update", async () => {
    const { sale, admin } = await deploy();
    await sale.connect(admin).setArcuPerUsd(ARCU(1000));
    await time.increase(86400 + 1);
    await expect(sale.connect(admin).setArcuPerUsd(ARCU(1300)))
      .to.be.revertedWithCustomError(sale, "PriceMovedTooFar");
    await sale.connect(admin).setArcuPerUsd(ARCU(1200));   // exactly +20% is allowed
    expect(await sale.arcuPerUsd()).to.equal(ARCU(1200));
  });

  it("enforces a minimum interval between updates", async () => {
    const { sale, admin } = await deploy();
    await sale.connect(admin).setArcuPerUsd(ARCU(1000));
    await expect(sale.connect(admin).setArcuPerUsd(ARCU(1100)))
      .to.be.revertedWithCustomError(sale, "PriceUpdateTooSoon");
  });

  it("is not settable by a random account", async () => {
    const { sale, alice } = await deploy();
    await expect(sale.connect(alice).setArcuPerUsd(ARCU(1000)))
      .to.be.revertedWithCustomError(sale, "AccessControlUnauthorizedAccount");
  });
});

describe("Operating draw", function () {
  it("is 20% of revenue while that is under the $5,000 cap", async () => {
    const { sale, alice } = await deploy();
    await buyMany(sale, alice, 100);                 // $5,000 revenue
    expect(await sale.drawableNow()).to.equal(USDC(1200));   // 20%, not the whole lot
  });

  it("is capped at $5,000 however large the month", async () => {
    const { sale, alice } = await deploy();
    await buyMany(sale, alice, 1000);                // $105,000 revenue; 20% = $21,000
    expect(await sale.drawableNow()).to.equal(USDC(5000));   // capped
  });

  it("pays out and cannot be drawn twice", async () => {
    const { sale, usdc, admin, ops, alice } = await deploy();
    await buyMany(sale, alice, 100);
    await sale.connect(admin).drawOperating(USDC(1200));
    expect(await usdc.balanceOf(ops.address)).to.equal(USDC(1200));
    expect(await sale.drawableNow()).to.equal(0n);
    await expect(sale.connect(admin).drawOperating(USDC(1)))
      .to.be.revertedWithCustomError(sale, "NothingToDraw");
  });

  it("cannot exceed the cap in one call", async () => {
    const { sale, admin, alice } = await deploy();
    await buyMany(sale, alice, 100);
    await expect(sale.connect(admin).drawOperating(USDC(1201)))
      .to.be.revertedWithCustomError(sale, "ExceedsDrawCap");
  });

  it("THE MONTH-ONE CASE: 100 licences at $60 does NOT hand over the lot", async () => {
    const { sale, alice } = await deploy();
    await buyMany(sale, alice, 100);
    const revenue = USDC(6000);
    const drawable = await sale.drawableNow();
    expect(drawable).to.equal(USDC(1200));
    expect(revenue - drawable).to.equal(USDC(4800));   // $4,800 still there for liquidity
  });

  it("allowance resets each 30-day period", async () => {
    const { sale, admin, alice } = await deploy();
    await buyMany(sale, alice, 100);
    await sale.connect(admin).drawOperating(USDC(1200));
    expect(await sale.drawableNow()).to.equal(0n);

    await time.increase(30 * 86400 + 1);
    expect(await sale.currentPeriod()).to.equal(1n);
    expect(await sale.drawableNow()).to.equal(0n);      // new period, no revenue yet
    await buyMany(sale, alice, 50);
    expect(await sale.drawableNow()).to.be.greaterThan(0n);
  });

  it("sends the rest to the immutable treasury address", async () => {
    const { sale, usdc, admin, treasury, alice } = await deploy();
    await buyMany(sale, alice, 100);
    const before = await usdc.balanceOf(treasury.address);
    await sale.connect(admin).withdrawToTreasury(USDC(4000));
    expect(await usdc.balanceOf(treasury.address) - before).to.equal(USDC(4000));
  });
});

describe("Licence supply", function () {
  it("keeps the sale and reserve pools separate", async () => {
    const { licence, sale, admin, treasury, alice } = await deploy();
    await buyMany(sale, alice, 100);
    expect(await licence.saleMinted()).to.equal(100n);
    expect(await licence.reservedMinted()).to.equal(0n);

    await licence.connect(admin).mintReserved(treasury.address, 10);   // the founder 10
    expect(await licence.reservedMinted()).to.equal(10n);
    expect(await licence.saleMinted()).to.equal(100n);                 // untouched
    expect(await licence.totalSupply()).to.equal(110n);
  });

  it("caps the reserve at 2,000", async () => {
    const { licence, admin, treasury } = await deploy();
    await expect(licence.connect(admin).mintReserved(treasury.address, 2001))
      .to.be.revertedWithCustomError(licence, "ReserveExhausted");
  });

  it("will not let the sale contract touch the reserve", async () => {
    const { licence, sale, treasury } = await deploy();
    const saleAddr = await sale.getAddress();
    const signer = await ethers.getImpersonatedSigner(saleAddr);
    await ethers.provider.send("hardhat_setBalance", [saleAddr, "0x56BC75E2D63100000"]);
    await expect(licence.connect(signer).mintReserved(treasury.address, 1))
      .to.be.revertedWithCustomError(licence, "AccessControlUnauthorizedAccount");
  });

  it("will not let a random account mint sale licences", async () => {
    const { licence, alice } = await deploy();
    await expect(licence.connect(alice).mintSale(alice.address, 1))
      .to.be.revertedWithCustomError(licence, "AccessControlUnauthorizedAccount");
  });

  it("hand-rolled totalSupply tracks both pools and survives transfers", async () => {
    // totalSupply() is no longer inherited from ERC721Enumerable — it is the sum
    // of two counters. LicenceSale depends on it for the first token id, so it
    // must stay correct across sale mints, reserve mints and transfers.
    const { licence, sale, admin, treasury, alice, bob } = await deploy();
    expect(await licence.totalSupply()).to.equal(0n);

    await buyMany(sale, alice, 7);
    expect(await licence.totalSupply()).to.equal(7n);

    await licence.connect(admin).mintReserved(treasury.address, 10);
    expect(await licence.totalSupply()).to.equal(17n);
    expect(await licence.totalSupply())
      .to.equal((await licence.saleMinted()) + (await licence.reservedMinted()));

    // Transfers move ownership without changing supply. They are locked until
    // the sale sells out, so open them first — this test is about the counters,
    // not the lock.
    await licence.connect(admin).openTransfers();
    await licence.connect(alice).transferFrom(alice.address, bob.address, 1);
    expect(await licence.totalSupply()).to.equal(17n);
    expect(await licence.ownerOf(1)).to.equal(bob.address);
  });

  it("no longer exposes the enumerable extension", async () => {
    const { licence } = await deploy();
    const names = licence.interface.fragments
      .filter((f) => f.type === "function").map((f) => f.name);
    expect(names).to.not.include("tokenOfOwnerByIndex");
    expect(names).to.not.include("tokenByIndex");
    expect(names).to.include("totalSupply");
  });

  it("gives the buyer real NFTs, not transferable until the sale sells out", async () => {
    const { licence, sale, admin, alice, bob } = await deploy();
    await buyMany(sale, alice, 3);
    expect(await licence.balanceOf(alice.address)).to.equal(3n);
    expect(await licence.ownerOf(1)).to.equal(alice.address);

    // A buyer owns it outright but cannot resell it mid-sale: the price ladder
    // rises, so a secondary market during the sale undercuts the sale itself.
    await expect(licence.connect(alice).transferFrom(alice.address, bob.address, 1))
      .to.be.revertedWithCustomError(licence, "TransfersLocked");

    await licence.connect(admin).openTransfers();
    await licence.connect(alice).transferFrom(alice.address, bob.address, 1);
    expect(await licence.ownerOf(1)).to.equal(bob.address);
  });
});

describe("Pausing", function () {
  it("halts and resumes sales", async () => {
    const { sale, admin, alice } = await deploy();
    await sale.connect(admin).pause();
    await expect(sale.connect(alice).buy(1, ethers.MaxUint256, 0))
      .to.be.revertedWithCustomError(sale, "EnforcedPause");
    await sale.connect(admin).unpause();
    await sale.connect(alice).buy(1, ethers.MaxUint256, 0);
    expect(await sale.totalSold()).to.equal(1n);
  });
});

describe("Ladder position survives a sale redeploy", function () {
  it("prices from the licence's issued count, not a local counter", async () => {
    // The sale used to hold its own totalSold. Replacing the sale then reset the
    // ladder to $50 while the licence pool kept its issued licences — silently
    // re-selling the cheapest rungs. totalSold() now reads licence.saleMinted().
    const { licence, sale, arcu, usdc, admin, treasury, ops, alice } = await deploy();
    await buyMany(sale, alice, 250);
    expect(await sale.totalSold()).to.equal(250n);
    const priceBefore = await sale.priceUSD(await sale.totalSold());

    // Stand up a replacement sale against the SAME licence contract.
    const Sale = await ethers.getContractFactory("LicenceSale");
    const sale2 = await Sale.deploy(await licence.getAddress(), await arcu.getAddress(),
      await usdc.getAddress(), treasury.address, ops.address, admin.address);
    await licence.connect(admin).grantRole(await licence.MINTER_ROLE(), await sale2.getAddress());
    await licence.connect(admin).revokeRole(await licence.MINTER_ROLE(), await sale.getAddress());

    // The new sale must pick up exactly where the old one left off.
    expect(await sale2.totalSold()).to.equal(250n);
    expect(await sale2.priceUSD(await sale2.totalSold())).to.equal(priceBefore);

    const [u] = await sale2.quote(1);
    expect(u).to.equal(USDC(Number(priceBefore)));
  });

  it("cannot drift from the licence contract", async () => {
    const { licence, sale, admin, treasury, alice } = await deploy();
    await buyMany(sale, alice, 30);
    await licence.connect(admin).mintReserved(treasury.address, 10);  // reserve is separate
    expect(await sale.totalSold()).to.equal(await licence.saleMinted());
    expect(await sale.totalSold()).to.equal(30n);                     // reserve not counted
    expect(await licence.totalSupply()).to.equal(40n);
  });
});
