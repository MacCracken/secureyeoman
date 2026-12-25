#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────
# SecureYeoman Release Script
#
# Usage: bash scripts/release.sh <version>
#   version: semver (e.g., 0.2.0, 1.0.0-beta.1)
#
# Steps:
#   1. Validate version format
#   2. Run tests
#   3. Run build
#   4. Bump the version everywhere (scripts/set-version.sh)
#   5. Create git tag
#   6. Print next steps
# ──────────────────────────────────────────────────────────────

set -euo pipefail

VERSION="${1:-}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(dirname "$SCRIPT_DIR")"

# ── Validate ─────────────────────────────────────────────────

if [ -z "$VERSION" ]; then
  echo "Usage: bash scripts/release.sh <version>"
  echo "Example: bash scripts/release.sh 0.2.0"
  exit 1
fi

if ! echo "$VERSION" | grep -qE '^[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.]+)?$'; then
  echo "ERROR: Invalid version format: $VERSION"
  echo "Expected semver format: X.Y.Z or X.Y.Z-pre.N"
  exit 1
fi

echo "╔══════════════════════════════════════════╗"
echo "║       SecureYeoman Release: $VERSION"
echo "╚══════════════════════════════════════════╝"
echo ""

cd "$ROOT_DIR"

# ── Check Clean Working Tree ─────────────────────────────────

if ! git diff --quiet || ! git diff --staged --quiet; then
  echo "ERROR: Working tree is not clean. Commit or stash changes first."
  exit 1
fi

# ── Run Tests ────────────────────────────────────────────────

echo "── Running tests..."
npm run test -- --run
echo "✓ Tests passed"
echo ""

# ── Run Build ────────────────────────────────────────────────

echo "── Building..."
npm run build
echo "✓ Build successful"
echo ""

# ── Bump Version ─────────────────────────────────────────────

# The release commit takes every changed file, so only the bump may change any.
if ! git diff --quiet; then
  echo "ERROR: The tests or the build changed tracked files:"
  git diff --name-only
  exit 1
fi

echo "── Bumping version to $VERSION..."

bash scripts/set-version.sh "$VERSION"

echo "✓ Version bumped"
echo ""

# ── Create Git Tag ───────────────────────────────────────────

echo "── Creating git commit and tag..."
git commit -a -m "release: $VERSION"
# No "v" prefix: the release workflow starts on tags that begin with a digit.
git tag -a "$VERSION" -m "Release $VERSION"
echo "✓ Tag $VERSION created"
echo ""

# ── Summary ──────────────────────────────────────────────────

echo "╔══════════════════════════════════════════╗"
echo "║           Release Ready!                  ║"
echo "╠══════════════════════════════════════════╣"
echo "║  Version: $VERSION"
echo "║  Tag:     $VERSION"
echo "╚══════════════════════════════════════════╝"
echo ""
echo "Next steps:"
echo "  git push origin main"
echo "  git push origin $VERSION"
echo ""
echo "To build Docker image:"
echo "  docker build -t secureyeoman:$VERSION ."
