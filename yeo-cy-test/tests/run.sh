#!/usr/bin/env bash
# One-command verification of the whole slice:
#   build (frontend emit + backend) → unit invariants → module tests → backend e2e → UI e2e.
# Each step stops the run when anything in it fails.
# Run from anywhere:  tests/run.sh
set -euo pipefail
cd "$(dirname "$0")/.."

# The tests expect the defaults, or set these themselves.
unset SY_SEAL_KEY SY_LOGIN_BURST SY_LOGIN_REFILL_MS
unset SECUREYEOMAN_SIGNING_KEY SECUREYEOMAN_JWT_SECRET SECUREYEOMAN_JWT_SECRET_PREVIOUS

./build.sh

echo "▸ unit invariants (cyrius run src/test.cyr)…"
cyrius run src/test.cyr

echo "▸ module tests (cyrius test tests/*.tcyr)…"
for t in tests/*.tcyr; do cyrius test "$t"; done

echo "▸ backend e2e (tests/verify.py)…"
python3 tests/verify.py

echo "▸ full-stack UI e2e (tests/ui_check.mjs)…"
node tests/ui_check.mjs

rm -f yeo.patra yeo-test.patra yeo-auth.key yeo-identity.key
echo "✓ all suites passed"
