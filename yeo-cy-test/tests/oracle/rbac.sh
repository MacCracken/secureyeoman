#!/usr/bin/env bash
# Runs the real Rust role table and prints the fixture tests/permissions.tcyr checks against:
# compiles crates/sy-core/src/auth/permissions.rs (as committed at HEAD, or at $1) with a stub
# of its one import, axum's Method. Rerun when that file changes, then update the test.
#   tests/oracle/rbac.sh [rev]
set -euo pipefail
cd "$(dirname "$0")"
rev="${1:-HEAD}"
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
git show "$rev:crates/sy-core/src/auth/permissions.rs" > "$out/permissions.rs"
cp rbac.rs "$out/main.rs"
cat > "$out/axum.rs" <<'R'
pub mod http {
    #[derive(PartialEq, Eq)]
    pub struct Method(&'static str);
    impl Method {
        pub const GET: Method = Method("GET");
        pub const HEAD: Method = Method("HEAD");
        pub const OPTIONS: Method = Method("OPTIONS");
        pub fn as_str(&self) -> &str { self.0 }
        pub fn from_bytes(b: &[u8]) -> Result<Method, ()> {
            Ok(Method(Box::leak(String::from_utf8(b.to_vec()).map_err(|_| ())?.into_boxed_str())))
        }
    }
}
R
rustc --edition 2024 --crate-type rlib --crate-name axum -o "$out/libaxum.rlib" "$out/axum.rs"
rustc --edition 2024 -A dead_code --extern axum="$out/libaxum.rlib" -o "$out/oracle" "$out/main.rs"
"$out/oracle" matrix > "$out/matrix"
"$out/oracle" resolve > "$out/resolve"
for role in admin operator auditor viewer service user; do
  echo "granted $role: $(grep -c "^$role|.*|1$" "$out/matrix" || true) of $(grep -c "^$role|" "$out/matrix")"
done
echo "matrix:  $(wc -l < "$out/matrix") lines, sha256 $(sha256sum < "$out/matrix" | cut -d' ' -f1)"
echo "resolve: $(wc -l < "$out/resolve") lines, $(grep -vc '|-|-$' "$out/resolve") mapped, sha256 $(sha256sum < "$out/resolve" | cut -d' ' -f1)"
echo "resources: $("$out/oracle" resources)"
echo "routes: $("$out/oracle" routes)"
