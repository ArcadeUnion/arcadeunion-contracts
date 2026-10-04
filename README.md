# ArcadeUnion — contracts

The Solidity for [ArcadeUnion](https://arcadeunion.com): a player-run network for browser
games, where players run nodes that store and serve game content and are paid for
measurable work.

This repository is published so the contracts can be read and audited. **Nothing here has
been security audited yet.**

## What is live

| | Chain | Address |
|---|---|---|
| `ArcadeUnionToken` (ARCU) | Avalanche C-Chain | [`0x1048D02787fB3304B9694C3a9f172549E58e77Bd`](https://snowscan.xyz/token/0x1048D02787fB3304B9694C3a9f172549E58e77Bd) |
| `GameTokenFactory` | Arcade Union Network (L1) | `0x2b47E2FCfC14616Ce5798Fac01B601e33bbA54d9` |
| `GameNFTFactory` | Arcade Union Network (L1) | `0xb1EACCf0233Adef6BF796348CF61E093c1F8f0Af` |
| `GameItemsFactory` | Arcade Union Network (L1) | `0x4C6F6A6076f122d8EDF1072FB0184a188dC2D90C` |
| `ArcadeRegistry` | Arcade Union Network (L1) | `0x6e81249d0854fB9EF1564Ac986e2BB8c152EF62A` |
| `ArcadeMarketplace` | Arcade Union Network (L1) | `0xf26e0C8ead8CE58C67405D0A698e90c04CdE25CF` |
| `ChainFiles` | Arcade Union Network (L1) | `0x0Fa9Cd9Ed4922534e19326A4297357E375a4D3F6` |

**Arcade Union Network** is a sovereign Avalanche L1 — `subnet-evm`, chain ID 242424,
Proof of Authority, converted with `ConvertSubnetToL1Tx`. Public RPC:
`https://mainnet.arcadeunion.com/rpc`.

Chain ID 242424 is shared by our mainnet L1, our Fuji L1 and a local devnet. It cannot
tell them apart — the **genesis hash** can, which is what `scripts/assert-chain.js`
checks before any script touches real state.

## What is deliberately not deployed

`EmissionController` releases the 18,000,000,000 ARCU that is not pre-minted. It is held
back on purpose: **no address holds `MINTER_ROLE` on the token**, so that supply cannot
currently be minted by anyone, including us. Deploying it unaudited would let anyone
eventually mint billions.

## Running it

```bash
npm install
npx hardhat test
```

**340 passing, 4 pending.** Nothing needs a network, a key or a funded account.

The four pending are deliberate. They check that things which must agree actually do —
that the website's hand-rolled ABI encoder matches the compiled contracts, that the
coordinator's leaderboard settlement reconciles against the on-chain payout, that a
whitelist built off-chain pushes on-chain correctly. Those live in sibling repositories
that are not published here, so the tests skip with a reason rather than failing. In the
full checkout the same suite runs **359 passing**.

## Reading it

The contracts carry long comments explaining *why* they are shaped as they are, including
the trade-offs that were rejected. A few worth starting with:

- `contracts/arcade/ArcadeMarketplace.sol` — why it settles in native coin rather than
  wrapping, and why the item moves before the money is split.
- `contracts/arcade/ChainFiles.sol` — files stored as contract *code* (SSTORE2), so
  reading them needs no contract call. A 979 KB wiki is stored through it on mainnet.
- `contracts/FounderNodeLicence.sol` — three supply pools that cannot borrow from each
  other, and a hand-rolled `totalSupply()` after `ERC721Enumerable` was dropped for gas.
- `contracts/EmissionController.sol` — a cumulative curve rather than a per-period drip,
  so rounding cannot accumulate against a hard cap.

## Known limitations, stated plainly

- **No security audit.** Not of any contract here.
- **The L1 has one validator** under Proof of Authority. It is not decentralised and we
  can halt it.
- **Native ARCU on the L1 is not the ARCU ERC-20 on the C-Chain.** They share a name and
  nothing else.
- **No sale has opened, no licences have been issued, and no rewards have been paid.**
- The off-chain coordinator, node client and SDK are not in this repository.

## Licence

MIT. Every contract carries an `SPDX-License-Identifier: MIT` header.

_Published at https://arcadeunion.com/contracts/ — `git clone https://arcadeunion.com/contracts.git`_

<!-- hook liveness check -->
