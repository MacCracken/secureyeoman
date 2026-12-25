#!/usr/bin/env bash
# concurrency_repro.sh — a guard for a fixed cyrius bug: under some 300 simultaneous requests, 3% of the
# answers came back with the bytes of two fields mixed, e.g. `{"ctatye":"-t","servire":"yeo.c1.0est",...}`
# for /api/health. That route has no database, parameters or lock, only json_v_build and sandhi's send.
# Until cyrius 6.3.15 an array local to a function was one buffer for all threads (FINDINGS.md).
#
# Usage:  ./build.sh && tests/concurrency_repro.sh [requests]
# Starts its own server in a temporary directory. Exits 1 when an answer is wrong or missing.
set -uo pipefail
cd "$(dirname "$0")/.."

EXP='{"status":"ok","service":"yeo-cy-test","version":"0.1.0"}'
N="${1:-300}"
BIN="$PWD/build/yeo-cy-test"
[ -x "$BIN" ] || { echo "build first: ./build.sh"; exit 2; }

if (exec 3<>/dev/tcp/127.0.0.1/8080) 2>/dev/null; then
  echo "port 8080 already in use — a stale yeo-cy-test? (pkill -x yeo-cy-test)"; exit 2
fi
TMP="$(mktemp -d)"
cp cert.pem key.pem "$TMP"
ln -s "$PWD/web" "$TMP/web"
(cd "$TMP" && exec "$BIN" >server.log 2>&1) &
SRV=$!
# Reap the server however this script ends (Ctrl-C, error), not only on the happy path.
trap 'kill "$SRV" 2>/dev/null; wait "$SRV" 2>/dev/null; rm -rf "$TMP"' EXIT
# wait for :8080
for _ in $(seq 1 50); do
  if (exec 3<>/dev/tcp/127.0.0.1/8080) 2>/dev/null; then break; fi
  kill -0 "$SRV" 2>/dev/null || { cat "$TMP/server.log"; exit 2; }
  sleep 0.1
done

requests=()
for i in $(seq 1 "$N"); do
  curl -s -m30 http://127.0.0.1:8080/api/health -o "$TMP/$i.txt" &
  requests+=($!)
done
wait "${requests[@]}"

bad=0
for i in $(seq 1 "$N"); do
  got="$(cat "$TMP/$i.txt" 2>/dev/null)"
  [ "$got" = "$EXP" ] || { bad=$((bad+1)); echo "  WRONG: ${got:-no answer}"; }
done
echo "concurrent /api/health: $bad / $N wrong (~$(( bad * 100 / N ))%)"
[ "$bad" -eq 0 ]
