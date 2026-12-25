#!/usr/bin/env bash
# Runs the real TypeScript audit chain and prints the fixture tests/audit.tcyr checks against: the
# hash, signature and canonicalization functions of packages/core/src/logging/audit-chain.ts (as
# committed at HEAD, or at $1), which define the 1.0.0 format. Needs node 23.6 or later (it strips
# the types). Rerun when that file changes, then update the test.
#   tests/oracle/audit.sh [rev] > tests/oracle/audit.txt
set -euo pipefail
cd "$(dirname "$0")"
rev="${1:-HEAD}"
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
{
  echo "import { createHash, createHmac } from 'node:crypto';"
  echo "type AuditEntry = any;"
  echo "const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');"
  echo "const hmacSha256 = (s: string, k: string) => createHmac('sha256', k).update(s).digest('hex');"
  git show "$rev:packages/core/src/logging/audit-chain.ts" |
    sed -n '/^function sortedKeysReplacer/,/^}/p; /^function computeEntryHash/,/^}/p; /^function computeSignature/,/^}/p'
  cat audit.ts
} > "$out/oracle.mts"
node --no-warnings "$out/oracle.mts"
