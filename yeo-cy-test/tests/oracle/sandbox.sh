#!/usr/bin/env bash
# Runs the real Rust sandbox module and prints the fixture tests/sandbox.tcyr checks against
# (sandbox.txt): compiles crates/sy-core/src/sandbox/ (as committed at HEAD, or at $1) into
# sandbox.rs, with serde from the local cargo cache. Each "tree" is a whole machine: its files are
# mounted over /proc and /sys/fs/cgroup in a mount namespace of the oracle's own.
#   tests/oracle/sandbox.sh [rev] > tests/oracle/sandbox.txt
#   tests/oracle/sandbox.sh live [rev]    runs the test, comparing it with the Rust on this machine
set -euo pipefail
cd "$(dirname "$0")"
live=0
if [ "${1:-}" = live ]; then live=1; shift; fi
rev="${1:-HEAD}"
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
mkdir -p "$out/src/sandbox"
for f in mod cgroup landlock seccomp; do
  git show "$rev:crates/sy-core/src/sandbox/$f.rs" > "$out/src/sandbox/$f.rs"
done
cp sandbox.rs "$out/src/main.rs"
cat > "$out/Cargo.toml" <<'T'
[package]
name = "oracle"
edition = "2024"
[dependencies]
serde = { version = "1", features = ["derive"] }
serde_json = "1"
T
CARGO_TARGET_DIR="$out/target" cargo build --quiet --offline --jobs 1 --manifest-path "$out/Cargo.toml"
oracle="$out/target/debug/oracle"
if [ "$live" = 1 ]; then
  cd ../..
  SY_SANDBOX_LIVE="$("$oracle" answer)" cyrius test tests/sandbox.tcyr
  exit
fi
"$oracle" parsers
for i in $(seq 0 $(($("$oracle" count) - 1))); do
  mkdir -p "$out/$i/proc" "$out/$i/cgroup"
  "$oracle" plant "$i" "$out/$i"
  unshare -rm bash -ec 'mount --bind "$1/cgroup" /sys/fs/cgroup; mount --bind "$1/proc" /proc; exec "$2" tree "$3"' \
    _ "$out/$i" "$oracle" "$i"
done
