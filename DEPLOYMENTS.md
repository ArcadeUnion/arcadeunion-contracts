# Deployments

## Arcade Union L1 — AVALANCHE MAINNET (chain 242424) — 2026-10-03

Sovereign L1, subnet `2AY2NuhAbxHLKoRhb13iLDgB1JbsXdViduBKA5EZ6yQgtLHVog`,
blockchain `2bg411HX8DoPrGJzwcTLGiWSxizcZ5XKSoGwUMfSnndWgiWrMd`. No public RPC yet.

| Contract | Address |
|---|---|
| `GameTokenFactory` | `0x2b47E2FCfC14616Ce5798Fac01B601e33bbA54d9` |
| `GameNFTFactory` | `0xb1EACCf0233Adef6BF796348CF61E093c1F8f0Af` |
| `GameItemsFactory` | `0x4C6F6A6076f122d8EDF1072FB0184a188dC2D90C` |
| `ArcadeRegistry` | `0x6e81249d0854fB9EF1564Ac986e2BB8c152EF62A` |
| `ArcadeMarketplace` | `0xC47dC122687FD6879ad0A4F7d1F8Ffb8d3CA64E6` |
| `ChainFiles` | `0x0Fa9Cd9Ed4922534e19326A4297357E375a4D3F6` |

**`GameNFTFactory` was redeployed on 2026-10-03 and `0x1fCE26091F023c86db748DbFDA9Bc7E6fc21EF55`
is superseded.** The original `GameNFT` did not implement ERC-2981, so every collection made
through it would have earned its creator nothing on resale, forever. Zero collections had been
created, so nothing was stranded by moving. The old factory still exists and still works; it is
simply no longer what the site, the SDK or the marketplace point at. Fuji's `0x98b8b242…` was
replaced the same day by `0x42c91b87D53032c08a2BF732597734C559e6B6b5`.

**`ArcadeMarketplace` was redeployed on 2026-10-04 and `0xf26e0C8ead8CE58C67405D0A698e90c04CdE25CF` is superseded.** Static analysis found `royaltyInfo` being consulted twice per sale — once to size the royalty against the fee cap, once to find the recipient — so the two calls could disagree and only the first was guarded. `_split` now returns the receiver from the same call that produced the amount. Nothing was stranded: `nextListingId` was still 1, so the old contract had never held a listing, a balance or a burn. The old one still exists and still works; it is simply no longer what the site, the SDK or the docs point at. The Fuji L1 marketplace was replaced the same day — `0xCBC8ef08…` superseded by `0xC5c860b6a6DCE412aEabf3643Fc31c896324419E` — and taken through a complete sale afterwards to prove the fixed royalty path on a real chain: a collection created with a 5% ERC-2981 royalty, minted, listed at 10 ARCU, bought by a fresh wallet, with all four shares (0.2 burn / 0.5 royalty / 0.3 platform / 9.0 seller) checked against balances and the contract holding nothing at the end.

`ArcadeMarketplace` settles in **native ARCU** and was taken through a complete sale on the Fuji
L1 before mainnet. `ChainFiles` holds the Unfinish'd game wiki — 18 files, 979,183 bytes, across
52 chunk contracts, for 39.451459425 ARCU — stored as contract code via SSTORE2 and read back
byte-identical. The Fuji L1 store is `0x6455c26a627378FfeE732eFed20Ca780293f9637`.

See `arcade-network/docs/MAINNET_L1.md` for the full account of this chain.

### The coordinator indexes ONE chain, and it is currently MAINNET

`data/config.json` on the server has a single `l1Market` block, so the marketplace index,
the item metadata endpoint and `/market/listings` all follow whichever chain it names.
**On 2026-10-04 it was pointed at the Fuji L1 for a test, then back to mainnet** once the
Unfinish'd land plots were minted there for real.

**The Unfinish'd Land**, `0x1F97A186fbcF274460DE6504A9A04573303a71Df` — ten Saltmarch
parcels, tokens 1-10, listings 1-10 at 100 ARCU each, settled in native ARCU. Made through
the permissionless `GameNFTFactory`, so no admin call and no Ledger was needed. The deed
ids in the game's `land_deeds.gd` ride in marketplace metadata only; the on-chain deed
path is GameItems and is still to come.

Its previous value was pointed at the **superseded** marketplace. To put it back on
mainnet, use these — note the address, which is the redeployed one:

```json
"l1Market": {
  "rpcUrl": "http://127.0.0.1:9670/ext/bc/2bg411HX8DoPrGJzwcTLGiWSxizcZ5XKSoGwUMfSnndWgiWrMd/rpc",
  "genesis": "0xdd9eb53913470e7c6d0e728806a3e800ad961123027eaa3e16069259b3fb7962",
  "address": "0xC47dC122687FD6879ad0A4F7d1F8Ffb8d3CA64E6",
  "nftFactory": "0xb1EACCf0233Adef6BF796348CF61E093c1F8f0Af",
  "itemsFactory": "0x4C6F6A6076f122d8EDF1072FB0184a188dC2D90C",
  "fromBlock": 0, "confirmations": 0
}
```

Switching chains means clearing the cursors as well, or the index resumes at a block
number that means nothing on the other chain:

```sql
DELETE FROM index_cursor WHERE name IN ('l1market','factories');
```

Factories are permissionless. Registry admin + verifier: **Ledger 1** `0x0c1a9724…`, set in the
constructor so no hot key ever held it. Registry is empty by design — no demo game. Deployed with
`scripts/deploy-arcade-mainnet.js` for 1.27 ARCU from a disposable key
`0x67256226f4613FcAD7192E50C4241c2091781B06`.

**Devnet, Fuji and mainnet all have chain ID 242424.** Run `scripts/assert-chain.js` (genesis-hash
check) before writing to any of them — `chainId` cannot tell them apart.

## Avalanche C-Chain MAINNET (43114) — 2026-09-14

**Token only.** Nothing else is deployed on mainnet.

| Contract | Address |
|---|---|
| ArcadeUnionToken (`ARCU`) | `0x1048D02787fB3304B9694C3a9f172549E58e77Bd` |

- Deploy tx `0xdc445971df1f5c4e45ae1eb2bf649c3153d0a0397036eb050a66d93f82c31b90`,
  block 95216651, **889,784 gas** (~0.0001 AVAX — base fee was 0.069 nAVAX post-Etna)
- solc 0.8.24, optimizer 200 runs, **evmVersion `cancun`**
- Deployed from `0x1B46B9637E2a8FE9383094753CEa218Ea8C721D3` at **nonce 0**, which
  is why it landed on the address predicted in `PARKED.md` — and the same address
  the token has on Fuji.

### Mainnet role wallets

**Both roles moved into a 2-of-2 Safe on 2026-10-01.** Current state:

| Role | Holder |
|---|---|
| Treasury (2,000,000,000 ARCU) | **Safe** `0xf695b3cf2B35C4f9dA04Ede54Ac413ca7F93A72f` |
| `DEFAULT_ADMIN_ROLE` | **Safe** `0xf695b3cf2B35C4f9dA04Ede54Ac413ca7F93A72f` |
| `MINTER_ROLE` | nobody |
| Deployer (holds no roles) | `0x1B46B9637E2a8FE9383094753CEa218Ea8C721D3` |

Safe 1.5.0 on 43114, threshold **2 of 2**, owners `0x5364Fbc72F…` (Ledger 2, hardware)
and `0x37d63068d1…` (hot wallet, independent seed). No modules, no guard. Singleton and
fallback handler verified against `safe-global/safe-deployments` canonical for 43114.
Full record: `arcade-network/docs/TREASURY_SAFE.md`.

The original EOAs now hold nothing:

| Former role | Address | State |
|---|---|---|
| Treasury EOA | `0xE447d0C086CD7cAc33cEbBAC913b1732053260AE` | 0 ARCU |
| Admin EOA | `0x3dA0B67ba3cd391103916F5FdfBb138F48D7f438` | role renounced |

The Fuji treasury and admin keys have lived in a `.env` on a laptop and must never hold
mainnet roles. `scripts/deploy-token-mainnet.js` refuses to run if either appears.

### State confirmed on-chain after deployment

All nine checks passed: name `Arcade Union Token`, symbol `ARCU`, 18 decimals,
cap 20,000,000,000, totalSupply 2,000,000,000, treasury holds all of it, admin
holds `DEFAULT_ADMIN_ROLE`, deployer holds nothing, and **nobody holds
`MINTER_ROLE`**.

That last point is what makes a token-only deployment safe: the remaining
18,000,000,000 cannot be minted by anyone until `MINTER_ROLE` is granted to an
EmissionController.

**Stated precisely, because it was once recorded loosely here:** `DEFAULT_ADMIN_ROLE`
administers `MINTER_ROLE`, so the admin could always have granted itself minter and minted
the full 18,000,000,000. "Cannot be minted by anyone, including the admin" was wrong — the
admin was one transaction away from it. From 2026-10-01 that transaction needs **two
signatures**, because the Safe is the sole admin.

### Why only the token

`EmissionController.genesis` is immutable and its `mint()` is **permissionless**.
Deployed now, twelve months of emission — 4.5 billion ARCU, 22.5% of the cap —
would accrue against a network with no nodes, and anyone could trigger the mint.
The rest of the set waits for an audit, multisigs and a real launch date.

### `hardhat verify` hung silently on mainnet — verify via the API instead

`npx hardhat verify --network avalanche` produced **zero output for seven
minutes** and never submitted. The constructor args here are plain addresses, so
this is not the quoted-string trap documented below — it is a separate failure.

What worked, instantly:

```bash
# extract the solc standard JSON input from artifacts/build-info/<hash>.json (the
# one whose output contains ArcadeUnionToken), then:
curl -X POST https://api.routescan.io/v2/network/mainnet/evm/43114/etherscan/api \
  --data-urlencode "module=contract" \
  --data-urlencode "action=verifysourcecode" \
  --data-urlencode "contractaddress=0x1048D02787fB3304B9694C3a9f172549E58e77Bd" \
  --data-urlencode "sourceCode@/tmp/standard-input.json" \
  --data-urlencode "codeformat=solidity-standard-json-input" \
  --data-urlencode "contractname=contracts/ArcadeUnionToken.sol:ArcadeUnionToken" \
  --data-urlencode "compilerversion=v0.8.24+commit.e11b9ed9" \
  --data-urlencode "constructorArguements=<abi-encoded args, no 0x>" \
  --data-urlencode "apikey=routescan"
```

Returned a GUID and `checkverifystatus` reported **Pass - Verified** on the first
poll — and that Pass is real, not a generic response: a bogus GUID returns
"Verification not found".

**But Routescan never published it.** An hour later `getabi` and `getsourcecode`
still report the contract unverified, while the same endpoints happily return
verified source for WAVAX. Re-submitting once the contract was fully indexed
(Routescan returns its bytecode and creation tx, so the indexer knows it) gave a
different identifier form — `43114#<address>` rather than a UUID — which
`checkverifystatus` then does not recognise at all.

**Working theory: mainnet verification now needs a real Etherscan V2 key.** The
Fuji run printed "Network and explorer-specific api keys are deprecated in favour
of the new Etherscan v2 api. Support for v1 is expected to end by May 31st,
2025" — a date long past. Fuji still accepts `routescan` as a dummy key; mainnet
appears to accept the submission and then decline to publish it.

Etherscan V2 does cover this chain — confirmed from its own chainlist:

| Chain | Endpoint |
|---|---|
| 43114 Avalanche C-Chain | `https://api.etherscan.io/v2/api?chainid=43114` |
| 43113 Avalanche Fuji | `https://api.etherscan.io/v2/api?chainid=43113` |

So the fix is a free Etherscan API key in `.env` as `ETHERSCAN_API_KEY`, and
verification through the V2 endpoint rather than Routescan's shim.

**That worked, first poll.** `Pass - Verified`, and this time it actually
published: 237,537 characters of source, compiler `v0.8.24+commit.e11b9ed9`,
optimizer on at 200 runs, evmVersion `cancun`, full 40-entry ABI readable.

### The contract is verified on snowscan.xyz, NOT on snowtrace.io

The two explorers keep **separate verification databases**:

| Explorer | Runs on | Status |
|---|---|---|
| **snowscan.xyz** | Etherscan | **verified** — source, ABI, compiler and optimizer all shown |
| snowtrace.io | Routescan | not published |

Routescan remains internally inconsistent: `checkverifystatus` returns
`Pass - Verified` for both the UUID and the canonical `43114#<address>` id, while
`getabi` on the same API returns "Contract source code not verified". Repeated
submissions — with a dummy key and with the real Etherscan key — all pass and
none publish. Their native `/contract/<address>` endpoint 404s.

To submit Snowtrace manually through its web UI, everything needed is saved:

- `verify-args/mainnet-token-standard-input.json` — the solc standard JSON input
- `verify-args/mainnet-token-ctor-args.txt` — ABI-encoded constructor args
- contract name `contracts/ArcadeUnionToken.sol:ArcadeUnionToken`
- compiler `v0.8.24+commit.e11b9ed9`, optimizer enabled, 200 runs, evm `cancun`

**The deployment itself is unaffected** — the contract is live and its state was
confirmed directly from chain. Verification is about whether the source is
readable on the explorer, not about whether the token works.

---

## Fuji testnet (43113) — 2026-09-13

Test deployment. Nothing here has value. None of it is the production system.

### Phase 1 — token and emission

| Contract | Address |
|---|---|
| ArcadeUnionToken (`ARCU`) | `0x1048D02787fB3304B9694C3a9f172549E58e77Bd` |
| EmissionController | `0x3E7a49c1BDf35b19fFf1dB3117B41EB54933fcd2` |

- Genesis timestamp `1789315192` (2026-09-13 16:59:52 UK)
- Compiled with **evmVersion `paris`**, solc 0.8.24, optimizer 200
- Both verified on testnet.snowtrace.io
- First emission confirmed: split landed 66.66 / 22.22 / 11.11, **0 wei stranded**

### Phase 3 — licence with the giveaway pool  (CURRENT, 2026-09-30)

Redeployed because `FounderNodeLicence` gained a third supply pool. USDCARC and the
ARCU token were reused; only the licence and its sale are new.

| Contract | Address |
|---|---|
| FounderNodeLicence (`AUNODE`) | `0x8BfE3BfE7932E48b0bC65bF58E40A0Ba2017134c` |
| LicenceSale | `0xB8b3792d98F959f3b1B78B57Af6577034882f760` |

- `MAX_SUPPLY` **12,500** — sale 11,500, reserve 500, **giveaway 500**
- `GIVEAWAY_MINTER_ROLE` granted to the **admin** on Fuji for convenience.
  **On mainnet it must have its own key** — the separation is the point of the role.
- Ladder reset to the opening rung, as designed: the position lives in the licence,
  so a fresh licence starts again. Next price **$60** (the $50 base plus the $10
  that funds the referral programme).
- The previous phase-2 licence `0x51c1CA81…` and its sale `0x09712fe1…` are
  superseded and hold the pre-giveaway code.

#### Verification: use Etherscan V2, and never trust Routescan's status endpoint

`npx hardhat verify --network fuji` **hung for over twenty minutes with no output and
never submitted** — the same failure this file already records for mainnet. It is not
the quoted-string trap; it is simply broken here too. Submit through the API instead.

Routescan's `checkverifystatus` was wrong in **both directions in the same session**:

| Contract | checkverifystatus said | what had actually happened |
|---|---|---|
| FounderNodeLicence | `Verification not found` | it had published |
| LicenceSale | `Pass - Verified` | it had not published |

**`getabi` / `getsourcecode` are the only reliable signal.** Ignore the status endpoint.

**Worse, Routescan accepted and published source that does not match the deployed
bytecode.** The first licence submission used a stale build-info and Routescan
published it anyway; Etherscan refused the same payload with *"Compiled contract
deployment bytecode does NOT match"*, which is the correct behaviour. Both are now
verified from the matching build.

**Pick the build-info by comparing bytecode, not by taking the first hit.** There were
three build-info files containing `FounderNodeLicence` and only one matched:

```bash
# deployed runtime vs each build-info's deployedBytecode.object
node -e 'see the loop used on 2026-09-30 — compare getCode() against
 j.output.contracts["contracts/X.sol"].X.evm.deployedBytecode.object'
```

`b2cf06ca18dab299298851b510bc517d.json` was the exact match for both contracts.

Working submission (Fuji, chainid 43113):

```bash
curl -X POST "https://api.etherscan.io/v2/api?chainid=43113" \
  --data-urlencode "module=contract" --data-urlencode "action=verifysourcecode" \
  --data-urlencode "contractaddress=0x..." \
  --data-urlencode "sourceCode@/tmp/input.json" \
  --data-urlencode "codeformat=solidity-standard-json-input" \
  --data-urlencode "contractname=contracts/X.sol:X" \
  --data-urlencode "compilerversion=v0.8.24+commit.e11b9ed9" \
  --data-urlencode "constructorArguements=<abi-encoded, no 0x>" \
  --data-urlencode "apikey=$ETHERSCAN_API_KEY"
```

Both returned `Pass - Verified` on the **first** poll. Verified on
**testnet.snowscan.xyz**; the licence is also published on testnet.snowtrace.io.

---

### Phase 2 — licence and sale  (SUPERSEDED by phase 3 above)

| Contract | Address |
|---|---|
| USDCARC (test dollar) | `0xFbc09aCc420B34bC7943a5685d370F31a6d1F1A6` |
| FounderNodeLicence (`AUNODE`) | `0x51c1CA81e337b82f16E16C1a236FfB780E72B031` |
| LicenceSale | `0x09712fe119B517d1C465324B29d30C5E33cF2641` |
| RewardDistributor | `0x7a821fb859a4dBfa8b82e441303f8683b5024f16` |

**RewardDistributor timings on Fuji are compressed** — a 5-minute cliff and a
30-minute vest, so the release curve can be watched rather than described.
Mainnet uses months. Set `CLIFF_SECONDS` / `VEST_SECONDS` to change them.

On a fresh full deployment the `EmissionController`'s `nodeRewards` address
should BE the distributor, so emission lands there directly instead of in an EOA.

`MAX_PER_TX` is **200**. `buy(200)` measured 5,204,712 gas on-chain — 16% of the
32,000,000 block limit, and less than `buy(50)` cost before Enumerable was dropped.

Two superseded sale contracts exist on this licence and have had `MINTER_ROLE`
revoked, so only the current one can mint: `0x006bAaC8D3529aAC710523f0dA205eB32a4F1450`
(MAX_PER_TX 50) and `0x7655eeA11d77D61b186A9Be2547Fdbc87472217A` (local
`totalSold` counter).

### The ladder position must not live in the sale contract

The sale originally held its own `totalSold`. Replacing the sale then reset the
ladder to $50 while the licence pool kept its issued licences — quietly
re-selling the cheapest rungs. `totalSold()` now reads `licence.saleMinted()`, so
the ladder survives a sale redeploy and the two can never drift. Confirmed live:
after redeploying against a licence with 50 issued, the new sale reported 50 and
priced accordingly. Two regression tests cover it.

#### Superseded phase-2 deployment (kept for reference)

The first phase-2 set used `ERC721Enumerable` and was replaced once that was
dropped. It still holds 2,016 sold licences and 5,520,000 ARCU of proven burns.

| Contract | Address |
|---|---|
| USDCARC (old) | `0x2e374BCCF9398214b0A6B1660c52DFc2F96e5e3f` |
| FounderNodeLicence (old) | `0x4Cf30f6DFDC34664A650c19466E1bAC55334833F` |
| LicenceSale (old) | `0x72A700C2d5C24729B0D00448546d942de22C33ab` |

- Compiled with **evmVersion `cancun`**, solc 0.8.24, optimizer 200
- `MINTER_ROLE` on the licence granted to `LicenceSale`
- `arcuPerUsd` set to `1000e18` — $0.001 per ARCU, a test figure only
- 2,000,000 USDCARC minted to the deployer; `faucet()` gives anyone 100,000

**Verification: all five current contracts are verified on testnet.snowtrace.io.**

Constructor-args files are kept in `verify-args/`. Always pass them with
`--constructor-args` rather than on the command line:

```
npx hardhat verify --network fuji --constructor-args verify-args/sale.js <address>
```

A shell-quoted string argument (the licence base URI) makes `hardhat verify` hang
silently with no output — that is what stalled the first several attempts. The
other trap is impatience: submission returns quickly but the result poll can take
two or three minutes, and killing the process before it returns leaves the
contract unverified even though the CLI said "Successfully submitted".

**Why the evmVersion differs between phases.** Phase 1 was compiled under `paris`.
OpenZeppelin 5.6's ERC-721 path uses `MCOPY`, which needs `cancun`, so phase 2
required the switch. The phase-1 addresses remain verified under their original
settings — do not try to re-verify them with the current config. A mainnet
deployment should build the whole set together under one setting.

**USDCARC is a test double.** It is deliberately not called "USD Coin" and is
named so that nobody can mistake it for Circle's USDC. Minting is open. It must
never be deployed to a live network.

### Wallets

| Role | Address |
|---|---|
| Deployer (holds no roles) | `0x1B46B9637E2a8FE9383094753CEa218Ea8C721D3` |
| Admin (`DEFAULT_ADMIN_ROLE`) | `0x28a19128717345524A54E1E8F3D1a51c0128CC47` |
| Treasury (2B ARCU pre-mint) | `0xF316B7BA2AcFB0B2ae35f7300CF6A8Bd607315c2` |
| Node rewards | `0xDE5521D2Ca874C2D31432246848a08539F1a73fD` |
| Game rewards | `0x536f5Dc5BeaEe2CE46d4B14A2cf2158e4A23C4d7` |
| Ecosystem — also standing in as operations | `0xc2bd42F487d965a6ec9C1938aA411D1Afdddf544` |

On mainnet, treasury and admin must be multisigs, and **operations needs its own
wallet** rather than sharing with ecosystem as it does here.

### Confirmed live on Fuji

- Purchase of 3 licences at $50 each — 521,192 gas
- `drawableNow()` returned $30 on $150 of revenue: 20%, not the whole lot
- **Bought through to licence 2,016 in 34 transactions, 188,597,668 gas total**
- **The ARCU burn path works.** First burn crossing licence 2,004. At 2,016:
  **5,520,000 ARCU burned**, and the supply reconciles exactly —
  `2,000,000,000 pre-mint + 151,398.4 emitted − 5,520,000 burned = 1,994,631,398.4`,
  which is precisely what the chain reports. The sale holds **0 ARCU**: the tokens
  were destroyed, not parked in a wallet.
- Ladder stepped correctly the whole way, reaching $690 at licence 2,016

### Stage 1 reward distribution, proven end to end

> **The engine that produced this run was retired on 2026-09-30.**
> `engine/stage1.js` and `scripts/publish-epoch.js` are deleted. They implemented
> the superseded flat rule — `emission / cap` per licence per day, paid for
> **holding** — which design s20.4 (2026-09-14) replaced with "pay for bytes
> delivered and storage held, not for hours online".
>
> Allocations are now produced solely by the coordinator
> (`coordinator/src/scoring.js`), and published with `aucoord epoch close` +
> `aucoord epoch publish`, which additionally rebuild the tree from the written
> file before publishing, check epoch sequencing against the chain, enforce the
> cumulative invariants, and refuse if the distributor cannot pay what the root
> promises. `publish-epoch.js` did none of those.
>
> **What this run proved is unaffected**: the settlement pipeline — engine to
> Merkle root to on-chain claim — with figures that reconcile to the wei.
> `epochs/epoch-1.json` is kept as the artefact; its `rule` string describes the
> retired formula and should be read as history.


Ran the stage 1 engine against real on-chain licence holdings (2,010 licences,
one holder), published the epoch root, and claimed against it:

- per licence per day: **684.93 ARCU** — `nodeEmissionPerDay / 12,000`, the constant
  that makes stage 1 simple (pool is `emission x counted/12,000`, split between
  those same `counted` licences)
- 30 days x 2,010 licences = **41,301,369.45 ARCU** allocated
- proportional rule confirmed: with 2,010 of 12,000 counted, **83.25% of the pool
  is never minted**
- claims reconcile exactly: funded 5,000,000 − holding 3,623,287.69 =
  **1,376,712.32 paid out = `totalClaimed`**
- nothing claimable before the cliff; released linearly after it; a second claim
  paid only the delta

`epochs/epoch-1.json` carries the full allocation data and proofs, so anyone can
rebuild the tree and check the published root.

**Slippage headroom is not optional.** Passing the exact quote as `maxUsdc` makes
purchases revert intermittently: the public RPC can serve slightly stale
`totalSold`, so the ladder steps up before the transaction executes. The batch
script sends 30% headroom and retries once against fresh state. Any real buyer
interface needs to do the same.

### Gas measured on Fuji / locally

| Action | Gas |
|---|---|
| USDCARC deploy | 512,750 |
| FounderNodeLicence deploy | 1,735,047 |
| LicenceSale deploy | 1,413,491 |
| `buy(1)` | 288,616 |
| `buy(10)` | 1,242,696 |
| `buy(50)` — max per tx | 5,838,221 |

### ERC721Enumerable dropped — gas after

`ERC721Enumerable` maintained on-chain owner and global index arrays at roughly
116k gas per mint. It was replaced with a hand-rolled `totalSupply()` returning
`saleMinted + reservedMinted`, which is all `LicenceSale` ever needed from it.

| Action | With Enumerable | Without | Change |
|---|---|---|---|
| FounderNodeLicence deploy | 1,735,047 | 1,542,803 | −11% |
| `buy(1)` | 288,616 | 219,142 | −24% |
| `buy(10)` | 1,242,696 | 344,257 | −72% |
| `buy(50)` | 5,838,221 | **1,356,382** | **−77%** |

Confirmed on-chain: `buy(50)` on the new sale used **1,461,782 gas** against
5,841,021 on the old one.

Lost in the trade: `tokenOfOwnerByIndex()` and `tokenByIndex()`. Wallets,
marketplaces and the transparency page all reconstruct ownership from Transfer
events, so nothing real depends on them.

## Mainnet

Not deployed. Audit, multisigs and hardware signing required first — see
NEXT-STEPS.md.
