#!/usr/bin/env bash
#
# Free static analysis over the contracts that can move ARCU.
#
# WHY THIS EXISTS
#   An auditor charging thousands should not be spending that time on findings
#   a free tool prints in thirty seconds. Run this first, fix what is real, and
#   hand the clean output to whoever quotes.
#
#   It is not a substitute for an audit. These tools find PATTERNS. Nothing here
#   checks whether the emission curve or the price ladder is economically right,
#   which is where the real risk lives.
#
# USAGE
#   npm run audit:static              # solhint, plus slither if it is installed
#   SLITHER=/path/to/slither npm run audit:static
#
#   Slither is not installed by this script; it is a Python package and where it
#   belongs is the operator's call:
#       python3 -m venv .venv && .venv/bin/pip install slither-analyzer
#       SLITHER=.venv/bin/slither npm run audit:static
#
# READING THE OUTPUT
#   Slither does not model OpenZeppelin's nonReentrant across functions, so it
#   reports reentrancy on guarded code. `uninitialized-local` is usually
#   Solidity's zero default. Triage, do not panic — and do not dismiss without
#   reading the code either, since this is how the royaltyInfo double-call was
#   found.
set -uo pipefail
cd "$(dirname "$0")/.."

# The contracts that can create, hold, price or move ARCU — the audit scope in
# applications/AUDIT_QUOTE_SUBMISSION.md. Keep the two lists in step.
SCOPE=(
  contracts/ArcadeUnionToken.sol
  contracts/EmissionController.sol
  contracts/LicenceSale.sol
  contracts/FounderNodeLicence.sol
  contracts/RewardDistributor.sol
  contracts/LeaderboardPrizePool.sol
  contracts/ArcadeUnionMarketplace.sol
  contracts/arcade/ArcadeMarketplace.sol
)

echo "── solhint ─────────────────────────────────────────────"
cfg=$(mktemp); trap 'rm -f "$cfg"' EXIT
cat > "$cfg" <<'JSON'
{"extends":"solhint:recommended","rules":{
  "compiler-version":"off","max-line-length":"off","no-inline-assembly":"off",
  "ordering":"off","gas-custom-errors":"off","use-natspec":"off",
  "func-visibility":["error",{"ignoreConstructors":true}]}}
JSON
out=$(npx -y solhint@latest -c "$cfg" "${SCOPE[@]}" 2>&1)
if echo "$out" | grep -qE '[0-9]+ error'; then
  echo "$out" | grep -E '\serror\s|^/|\.sol'
  echo "  ERRORS above."
else
  echo "  no errors."
fi
sec=$(echo "$out" | grep -E 'reentrancy|low-level-calls|tx-origin|not-rely-on-time|check-send-result|avoid-call-value|delegatecall|avoid-suicide' || true)
[ -n "$sec" ] && { echo "  security rules:"; echo "$sec"; } || echo "  no security-rule hits."

echo
echo "── slither ─────────────────────────────────────────────"
SL="${SLITHER:-$(command -v slither || true)}"
if [ -z "$SL" ]; then
  echo "  not installed — see USAGE in this script. Skipping."
  exit 0
fi

json=$(mktemp); rm -f "$json"
"$SL" . --exclude-informational --exclude-optimization --json "$json" >/dev/null 2>&1
[ -f "$json" ] || { echo "  slither produced no report (did hardhat compile?)."; exit 0; }

python3 - "$json" <<'PY'
import json, sys, collections
d = json.load(open(sys.argv[1]))
res = d.get("results", {}).get("detectors", [])
print("  all findings:", ", ".join(f"{k} {v}" for k, v in
      sorted(collections.Counter(r["impact"] for r in res).items())) or "none")

SCOPE = {"ArcadeUnionToken","EmissionController","LicenceSale","FounderNodeLicence",
         "RewardDistributor","LeaderboardPrizePool","ArcadeUnionMarketplace","ArcadeMarketplace"}
hits = []
for r in res:
    if r["impact"] not in ("High", "Medium"):
        continue
    files = {e.get("source_mapping", {}).get("filename_short", "") for e in r.get("elements", [])}
    if any(any(s in f for s in SCOPE) for f in files):
        hits.append(r)

print(f"  in-scope High/Medium: {len(hits)}")
for r in hits:
    first = r["description"].strip().splitlines()[0]
    print(f"    [{r['impact']}/{r['confidence']}] {r['check']}: {first[:120]}")
PY
rm -f "$json"
