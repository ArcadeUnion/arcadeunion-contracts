# What to do next

Written 2026-09-13. Work through in order. Nothing here touches real money.

---

## Step 1 — Right now (2 minutes)

```bash
cd ~/ArcadeUnion/contracts && npm test
```

That's it. It compiles the contracts and runs 22 tests entirely on your own
machine — no network, no wallet, no keys, nothing spent. You should see
`22 passing`. If you do, the contracts do what they're supposed to.

Nothing is deployed and nothing can be until you deliberately do Step 3.

---

## Step 2 — Get a throwaway wallet (10 minutes)

You need a wallet that will deploy the test contracts. **Create a brand new one.**

1. In MetaMask (or Core), create a **new account** — not one you've ever held
   real funds in, and not one you intend to.
2. Copy its address. This is your `DEPLOYER`.
3. Export its private key. This goes in `.env` and nowhere else.

**Key rules, which matter more than anything else in this document:**

- Never paste a private key into a chat window. Not ChatGPT, not me, not Discord,
  not a support form. Anyone who has it owns everything the wallet owns.
- `.env` is git-ignored. Don't move the key anywhere else, don't screenshot it.
- This throwaway key is for **Fuji testnet only**. Mainnet gets a different
  process entirely — see Step 6.

## Step 3 — Fund ONLY the deployer (5 minutes)

**Do not split your test AVAX across the wallets.** Only the deployer spends gas.
The other four addresses just *receive* tokens — they never send a transaction
during deployment, so they need nothing at all. An address holds tokens perfectly
well having never been funded.

Put essentially all of your test AVAX in the deployer. If you later want to test
sending tokens *out* of the treasury wallet, forward it ~0.05 then.

**How much is enough:**

| Fuji base fee | One full deployment | 5 deployments + 50 test txs |
|---|---|---|
| ~0 (current) | 0.000002 AVAX | negligible |
| 25 nAVAX (classic minimum) | 0.044 AVAX | 0.34 AVAX |

2 test AVAX is roughly **45 full deployments** even at the classic minimum, and
effectively unlimited at the current base fee. You have plenty. Fuji AVAX is hard
to get, so don't scatter it.

## Step 4 — Fill in the addresses (10 minutes)

```bash
cd ~/ArcadeUnion/contracts
cp .env.example .env
```

Then edit `.env`. Six values:

| Variable | What to put (Fuji) |
|---|---|
| `DEPLOYER_PRIVATE_KEY` | The throwaway key from Step 2 |
| `TREASURY_ADDRESS` | Receives the 2,000,000,000 ARCU pre-mint |
| `ADMIN_ADDRESS` | Holds admin rights |
| `NODE_REWARDS_ADDRESS` | Receives the node share of each mint |
| `GAME_REWARDS_ADDRESS` | Receives the games share |
| `ECOSYSTEM_ADDRESS` | Receives the ecosystem share |

For a Fuji run these can all be accounts you control — make five more MetaMask
accounts so you can actually watch the splits land in different places. That is
the whole point of testing it.

On mainnet several of them **must** be multisigs instead. Step 6.

## Step 4b — Check it before you spend anything

```bash
npm run preflight
```

This validates `.env` without sending a transaction. It derives your deployer
address from the private key and prints it, so you can confirm with your own eyes
that it matches the wallet you funded. **It never prints the key itself.**

It also checks all five addresses are valid, warns if any are duplicated or if
admin is an EOA, reads the live chain base fee, and confirms you have enough gas.

If it says "All checks passed", you are clear to deploy.

## Step 5 — Do the free testing FIRST (this is the important one)

Most of what's worth testing cannot be tested on Fuji at all, because **you cannot
fast-forward time on a public testnet**. On Fuji you would wait real days to see
meaningful emission. Locally you can run all 30 years in ten seconds:

```bash
npx hardhat run scripts/local-demo.js
```

That deploys, then mints year by year through the whole schedule, showing emission
tapering, the 6:2:1 split accumulating, supply approaching the cap without ever
reaching it, and emission stopping after year 30. Free, repeatable, no wallet, no
key, no network. Run it as often as you like.

Use Fuji for the things only a real network can show you: deployment mechanics,
MetaMask recognising the token, explorer verification, real block times, real gas.
Use local for everything about the economics.

## Step 5b — Deploy to Fuji

Rehearse the deployment script locally first:

```bash
npx hardhat node                                          # terminal 1
npx hardhat run scripts/deploy.js --network localhost     # terminal 2
```

Then the real testnet deploy:

```bash
npm run deploy:fuji
```

It prints both contract addresses and the post-deploy state. Save those addresses.

Then **verify the source on the Fuji explorer** (testnet.snowtrace.io) so the code
is publicly readable. This is free and it's the thing that lets anyone confirm the
deployed bytecode matches the source you published.

---

## What to actually test on Fuji

Deploying isn't the test. This is:

- [ ] Treasury holds exactly 2,000,000,000 ARCU and total supply is exactly that
- [ ] Call `mint()` from a **random** account — it should work, it's permissionless
- [ ] Check the three reward wallets got the split in 6:2:1 proportion
- [ ] Wait a day, call `mint()` again, confirm roughly a day's emission arrives
- [ ] Try `mint()` twice in quick succession — the second gives almost nothing
- [ ] Try minting from a wallet without `MINTER_ROLE` — must fail
- [ ] Revoke `MINTER_ROLE` from the controller, confirm emission stops
- [ ] Add ARCU to MetaMask by contract address and confirm it shows as ARCU

Run it for a few weeks. The point of a testnet is to be bored by it.

---

## Step 6 — Before mainnet (do NOT skip)

Mainnet is different in kind, not degree.

1. **Get it audited.** This is the real cost and the real gate.
2. **Treasury and admin become multisigs** (Safe), never single wallets. A
   compromised laptop must not equal a compromised project.
3. **Deploy signed from a hardware wallet**, not a key in a file.
4. **The deployer must end up holding nothing** — there's already a test asserting
   this, but confirm it on-chain afterwards.
5. **Publish both addresses** on arcadeunion.com/transparency.html. The address
   book rows are already sitting there saying "Not yet created".

Remember: the ticker `ARCU` is not reserved by deploying. Anyone can deploy another
token calling itself ARCU. **The contract address is the only real identifier**,
which is exactly why publishing it on a domain you control is worth doing properly.

---

## Costs

### Gas — negligible

Measured from your actual contracts (1,768,665 gas for the full deployment):

| Gas price | Deployment | One `mint()` |
|---|---|---|
| 0.09 nAVAX (live today) | **$0.001** | $0.0001 |
| 25 nAVAX (historic norm) | $0.33 | $0.025 |
| 100 nAVAX (congested) | $1.31 | $0.10 |

Even at several hundred times today's gas price, deploying both contracts costs
about a pound. Calling `mint()` every day for a year costs a few pence at current
prices. **Hold 1–2 AVAX (~$11) as a working float** and you will not think about
gas again.

Fuji testnet: free.

### Everything else

| Item | Cost | Notes |
|---|---|---|
| Source verification on Snowtrace | Free | Do it every time |
| Safe multisig deployment | Gas only | Same order as above |
| **Security audit** | **The real number** | See below |
| CoinGecko / CMC listing | Free to apply | Not needed for a month+ |
| DEX pool creation | Gas only | The *liquidity* is capital, not a fee |

**On the audit.** It is the dominant cost and the one worth getting right.
Indicative ranges only — get actual quotes for your scope:

- Independent auditor or small firm: roughly **$5,000–$20,000**
- Established audit firm: **$30,000–$100,000+**
- Competitive platforms (Code4rena, Sherlock, Cantina): different model, priced
  by prize pool

Two contracts is a modest scope. All six — token, emission, licence NFT, sale,
reward distributor, treasury — is a much bigger one, and the sale contract is the
one that will handle real money. Budget for auditing the **whole system**, not
just the token, and get quotes for the full scope before committing.

Nothing forces the audit to happen before the Fuji work. Do the testing first —
an audit of code you're still changing is money burned.
