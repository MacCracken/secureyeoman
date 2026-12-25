#!/usr/bin/env bash
# Runs the real Rust types and prints the fixture tests/types.tcyr checks against: compiles
# crates/sy-core/src/types (as committed at HEAD, or at $1) with the serde, serde_json and toml of
# that commit's Cargo.lock, offline. Rerun when those files change:
#   tests/oracle/types.sh [rev] > tests/oracle/types.txt
# A second argument, `-`, answers `what TAB input` lines from stdin instead (see types.rs).
set -euo pipefail
cd "$(dirname "$0")"
rev="${1:-HEAD}"
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
mkdir -p "$out/src/types"
for f in mod api auth config memory; do
  git show "$rev:crates/sy-core/src/types/$f.rs" > "$out/src/types/$f.rs"
done
git show "$rev:crates/Cargo.lock" > "$out/Cargo.lock"
cp types.rs "$out/src/main.rs"
cat > "$out/Cargo.toml" <<'T'
[package]
name = "oracle"
version = "0.0.0"
edition = "2024"

[dependencies]
serde = { version = "1", features = ["derive"] }
serde_json = "1"
toml = "1"

[lints.rust]
unused = "allow"

[workspace]
T
cd "$out"
CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$out/target}" cargo build --offline --quiet >&2
"${CARGO_TARGET_DIR:-$out/target}/debug/oracle" "${@:2}"
