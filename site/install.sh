#!/bin/bash
# install.sh — SecureYeoman one-line installer
#
# Usage:
#   curl -fsSL https://secureyeoman.ai/install | bash
#   curl -fsSL https://secureyeoman.ai/install | bash -s -- --dir /usr/local/bin
#   curl -fsSL https://secureyeoman.ai/install | bash -s -- --edge
#
# Options:
#   --dir <path>    Installation directory (default: /usr/local/bin)
#   --version <v>  Specific version to install (default: latest)
#   --edge          Install the minimal edge binary (sy-edge, Linux x64 only)
#
# Every file is checked against the release's SHA256SUMS before it is installed.
# That catches a damaged download. It does not prove who built the file, because
# the sums come from the same place; for that, verify the cosign signature:
# https://github.com/MacCracken/secureyeoman/blob/main/docs/guides/enterprise/supply-chain-security.md

set -e

INSTALL_DIR="/usr/local/bin"
VERSION=""
TIER="core"  # core | edge

while [[ $# -gt 0 ]]; do
  case $1 in
    --dir) INSTALL_DIR="$2"; shift 2 ;;
    --version) VERSION="$2"; shift 2 ;;
    --edge) TIER="edge"; shift ;;
    *) echo "Unknown option: $1"; exit 1 ;;
  esac
done

# Download a URL to a file, or to stdout with "-"
fetch() {
  if command -v curl &>/dev/null; then
    curl -fsSL --retry 3 "$1" -o "$2"
  elif command -v wget &>/dev/null; then
    wget -qO "$2" "$1"
  else
    echo "Error: curl or wget is required" >&2
    return 1
  fi
}

# Detect OS and architecture
_UNAME_S=$(uname -s)
ARCH=$(uname -m | sed 's/x86_64/x64/;s/aarch64/arm64/;s/arm64/arm64/')

case "$_UNAME_S" in
  Linux*)   OS="linux" ;;
  Darwin*)  OS="darwin" ;;
  MINGW*|MSYS*|CYGWIN*)
    OS="windows"
    INSTALL_DIR="${INSTALL_DIR:-$USERPROFILE/bin}"
    ;;
  *)
    echo "Unsupported OS: $_UNAME_S (supported: linux, darwin, windows via Git Bash)"
    exit 1
    ;;
esac

# Get latest version if not specified
if [[ -z "$VERSION" ]]; then
  VERSION=$(fetch https://api.github.com/repos/MacCracken/secureyeoman/releases/latest - \
    | grep '"tag_name"' | cut -d'"' -f4)
  if [[ -z "$VERSION" ]]; then
    echo "Could not determine latest version. Specify with --version <tag>"
    exit 1
  fi
fi

# Binary naming: secureyeoman-<VERSION>-[edge-]<os>-<arch>[.exe]
# (SemVer era — CalVer date-tag prefix retired at 0.5.0)
if [[ "$TIER" == "edge" ]]; then
  if [[ "$OS" != "linux" || "$ARCH" != "x64" ]]; then
    echo "--edge supports linux-x64 only."
    exit 1
  fi
  BINARY_NAME="secureyeoman-${VERSION}-edge-linux-x64"
elif [[ "$OS" == "windows" ]]; then
  BINARY_NAME="secureyeoman-${VERSION}-windows-${ARCH}.exe"
else
  BINARY_NAME="secureyeoman-${VERSION}-${OS}-${ARCH}"
fi

RELEASE_URL="https://github.com/MacCracken/secureyeoman/releases/download/${VERSION}"
if [[ "$TIER" == "edge" ]]; then
  DEST="${INSTALL_DIR}/secureyeoman-edge"
elif [[ "$OS" == "windows" ]]; then
  DEST="${INSTALL_DIR}/secureyeoman.exe"
else
  DEST="${INSTALL_DIR}/secureyeoman"
fi

echo "Installing secureyeoman ${VERSION} (${OS}/${ARCH})..."
echo "  Source: ${RELEASE_URL}/${BINARY_NAME}"
echo "  Destination: ${DEST}"

mkdir -p "$INSTALL_DIR"

# Download inside the target directory, so that the final move is a rename: an
# interrupted or damaged download never touches a binary that already works.
TMP_DIR=$(mktemp -d "${INSTALL_DIR}/.secureyeoman-install.XXXXXX") || {
  echo "Error: cannot write to ${INSTALL_DIR}. Run as root, or choose another directory with --dir."
  exit 1
}
trap 'rm -rf "$TMP_DIR"' EXIT

# Download a release file and check it against SHA256SUMS
fetch_verified() {
  local name="$1" expected actual
  fetch "${RELEASE_URL}/${name}" "${TMP_DIR}/${name}" || {
    echo "Error: could not download ${RELEASE_URL}/${name}"
    exit 1
  }
  expected=$(awk -v f="$name" '$2 == f || $2 == "*" f { print $1 }' "${TMP_DIR}/SHA256SUMS")
  if command -v sha256sum &>/dev/null; then
    actual=$(sha256sum < "${TMP_DIR}/${name}")
  else
    actual=$(shasum -a 256 < "${TMP_DIR}/${name}")
  fi
  if [[ -z "$expected" || "${actual%% *}" != "$expected" ]]; then
    echo "Error: ${name} does not match the SHA256SUMS of release ${VERSION}; nothing was installed."
    exit 1
  fi
}

fetch "${RELEASE_URL}/SHA256SUMS" "${TMP_DIR}/SHA256SUMS" || {
  echo "Error: could not download ${RELEASE_URL}/SHA256SUMS"
  exit 1
}
fetch_verified "$BINARY_NAME"

# The server reads its SQL migrations from migrations/ beside the binary and does
# not start without them. The edge binary has no database.
if [[ "$TIER" != "edge" ]]; then
  MIGRATIONS_ARCHIVE="secureyeoman-${VERSION}-migrations.tar.gz"
  if grep -qF "$MIGRATIONS_ARCHIVE" "${TMP_DIR}/SHA256SUMS"; then
    fetch_verified "$MIGRATIONS_ARCHIVE"
    tar -xzof "${TMP_DIR}/${MIGRATIONS_ARCHIVE}" -C "$TMP_DIR"
  else
    # Releases up to 0.5.5 have no archive: take the files from the tagged source.
    mkdir "${TMP_DIR}/migrations"
    for sql in 001_community.sql 002_pro.sql 003_enterprise.sql; do
      fetch "https://raw.githubusercontent.com/MacCracken/secureyeoman/${VERSION}/packages/core/src/storage/migrations/${sql}" \
        "${TMP_DIR}/migrations/${sql}" || {
        echo "Error: could not download the SQL migrations of ${VERSION}; nothing was installed."
        exit 1
      }
    done
  fi
  # The dashboard goes beside the binary too. Releases up to 0.5.5 have none.
  DASHBOARD_ARCHIVE="secureyeoman-${VERSION}-dashboard.tar.gz"
  if grep -qF "$DASHBOARD_ARCHIVE" "${TMP_DIR}/SHA256SUMS"; then
    fetch_verified "$DASHBOARD_ARCHIVE"
    tar -xzof "${TMP_DIR}/${DASHBOARD_ARCHIVE}" -C "$TMP_DIR"
  fi

  # Everything is downloaded and checked: move it into place.
  mkdir -p "${INSTALL_DIR}/migrations"
  # The server may run as another user than the one installing.
  chmod 755 "${INSTALL_DIR}/migrations"
  chmod 644 "${TMP_DIR}"/migrations/*.sql
  mv -f "${TMP_DIR}"/migrations/*.sql "${INSTALL_DIR}/migrations/"
  if [[ -d "${TMP_DIR}/secureyeoman-dashboard" ]]; then
    chmod -R u=rwX,go=rX "${TMP_DIR}/secureyeoman-dashboard"
    rm -rf "${INSTALL_DIR}/secureyeoman-dashboard"
    mv "${TMP_DIR}/secureyeoman-dashboard" "${INSTALL_DIR}/secureyeoman-dashboard"
  fi
fi

chmod 755 "${TMP_DIR}/${BINARY_NAME}"
mv -f "${TMP_DIR}/${BINARY_NAME}" "$DEST"

echo ""
echo "✓ secureyeoman ${VERSION} installed at ${DEST}"
echo ""
echo "Next steps for the server (it needs PostgreSQL 16+ with the pgvector extension):"
echo "  secureyeoman init          # Setup wizard; asks for the database address"
echo "  secureyeoman start         # Start the server"
echo ""
echo "Next steps for an edge node (--edge):"
echo "  export SECUREYEOMAN_EDGE_API_TOKEN=<token>    # e.g. from: openssl rand -hex 32"
echo "  secureyeoman-edge start --parent http://<server>:18789"
