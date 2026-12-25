#!/usr/bin/env bash
# Runs the real Rust DLP classifier and redactor and prints the fixture tests/privacy.tcyr checks
# against: builds crates/sy-core/src/privacy (as committed at HEAD, or at $1) into privacy.rs with
# the crate versions of that revision's Cargo.lock, which must be in cargo's cache already
# (--offline). Rerun when the module or Cargo.lock changes, then save the output as privacy.txt.
#   tests/oracle/privacy.sh [rev] [texts per topic]              the fixture
#   tests/oracle/privacy.sh <rev> <count> <topic> <seed>         texts and answers, to look at
#   tests/oracle/privacy.sh <rev> 0 classify < text              one answer
set -euo pipefail
cd "$(dirname "$0")"
rev="${1:-HEAD}"
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
mkdir -p "$out/src/privacy"
for f in privacy/mod.rs privacy/redact.rs; do
  git show "$rev:crates/sy-core/src/$f" > "$out/src/$f"
done
git show "$rev:crates/Cargo.lock" > "$out/Cargo.lock"
cp privacy.rs "$out/src/main.rs"
cat > "$out/Cargo.toml" <<'T'
[package]
name = "privacy-oracle"
version = "0.0.0"
edition = "2024"
[dependencies]
regex = "1"
serde = { version = "1", features = ["derive"] }
serde_json = "1"
sha2 = "*"
T
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$out/target}"
cargo build --quiet --offline --release --manifest-path "$out/Cargo.toml"
if [ $# -lt 3 ]; then
  grep -A1 -E '^name = "(regex|regex-syntax)"$' "$out/Cargo.lock" | grep -v '^--' | sed -E 's/.*"(.*)"/\1/' | paste -d' ' - - | sed 's/^/crate: /'
fi
"$CARGO_TARGET_DIR/release/privacy-oracle" privacy.json "${2:-2000}" "${@:3}"
