/**
 * Deploy the Arcade Union contract suite to the MAINNET L1 (chain 242424).
 *
 *   npx hardhat run scripts/deploy-arcade-mainnet.js --network arcademainnet
 *
 * WHY THIS IS SEPARATE FROM THE OTHER DEPLOY SCRIPTS
 *
 * 1. THE CHAIN GUARD. The devnet, the Fuji L1 and this chain all have chain ID
 *    242424, so `chainId !== 242424n` passes on all three. This asserts the
 *    GENESIS HASH, which is unique per chain, before it writes anything.
 *
 * 2. NO DEMO DATA. deploy-arcade-registry.js registers a sample game
 *    ("Pixel Racers") against example contracts. That is useful on a testnet
 *    and wrong on mainnet: a registry whose first entry is invented is worse
 *    than an empty one, especially one shown to investors. This deploys the
 *    infrastructure and registers nothing.
 *
 * 3. ADMIN IS THE HARDWARE WALLET FROM BIRTH. ArcadeRegistry grants
 *    DEFAULT_ADMIN_ROLE and VERIFIER_ROLE to its constructor argument, so the
 *    admin is set to Ledger 1 directly rather than deployed to a hot key and
 *    transferred afterwards. There is then no window in which a key on a
 *    laptop controls the registry.
 *
 *    The three factories are PERMISSIONLESS -- no owner, no privileged
 *    functions -- so the deployer holds nothing over them and the deployer key
 *    is disposable once this has run.
 */
const { ethers, network } = require("hardhat");
const { assertChain } = require("./assert-chain");

const REGISTRY_ADMIN = "0x0c1a9724943e6169146B8c4FcF7A1e70F5849FE4"; // Ledger 1, hardware

async function one(name, ...args) {
  const F = await ethers.getContractFactory(name);
  const c = await F.deploy(...args);
  await c.waitForDeployment();
  const addr = await c.getAddress();
  const code = await ethers.provider.getCode(addr);
  console.log(`  ${name.padEnd(18)} ${addr}  ${((code.length - 2) / 2).toLocaleString("en-GB")} bytes`);
  return addr;
}

/**
 * Which chain this is allowed to touch.
 *
 * It was hardcoded to "arcademainnet" so that a mistyped --network could not
 * reach the wrong chain. That protection has to survive being made
 * configurable, so this is an ALLOWLIST and not `network.name`: passing
 * network.name straight through would make assertChain's name check compare a
 * value against itself and always pass, which is the whole guard gone.
 */
const ALLOWED = new Set(["arcademainnet", "arcade20b"]);

async function main() {
  const target = process.env.DEPLOY_TARGET || "arcademainnet";
  if (!ALLOWED.has(target)) {
    throw new Error(`refusing to deploy to "${target}" — not in the allowlist`);
  }
  const info = await assertChain(target);
  console.log(`\n  chain verified: ${info.network}, chainId ${info.chainId}`);
  console.log(`  genesis       : ${info.genesis}`);

  const [dep] = await ethers.getSigners();
  const bal = await ethers.provider.getBalance(dep.address);
  console.log(`  deployer      : ${dep.address}  ${ethers.formatEther(bal)} ARCU`);
  if (bal === 0n) throw new Error("deployer has no ARCU for gas");
  console.log(`  registry admin: ${REGISTRY_ADMIN} (Ledger 1)\n`);

  const tokenFactory = await one("GameTokenFactory");
  const nftFactory   = await one("GameNFTFactory");
  const itemsFactory = await one("GameItemsFactory");
  const registry     = await one("ArcadeRegistry", REGISTRY_ADMIN);

  // Prove the admin landed where intended rather than trusting the constructor.
  const reg = await ethers.getContractAt("ArcadeRegistry", registry);
  const ADMIN_ROLE = await reg.DEFAULT_ADMIN_ROLE();
  const adminOk = await reg.hasRole(ADMIN_ROLE, REGISTRY_ADMIN);
  const deployerHasAdmin = await reg.hasRole(ADMIN_ROLE, dep.address);

  console.log(`\n  registry admin is Ledger 1     : ${adminOk}`);
  console.log(`  registry admin is the deployer : ${deployerHasAdmin}  (must be false)`);
  console.log(`  spent                          : ${ethers.formatEther(bal - await ethers.provider.getBalance(dep.address))} ARCU\n`);

  console.log("  --- addresses ---");
  console.log(JSON.stringify({ network: network.name, chainId: info.chainId,
    tokenFactory, nftFactory, itemsFactory, registry, registryAdmin: REGISTRY_ADMIN }, null, 2));

  if (!adminOk || deployerHasAdmin) throw new Error("registry admin is not what was intended");
}

main().catch((e) => { console.error("\n" + (e.message || e) + "\n"); process.exit(1); });
