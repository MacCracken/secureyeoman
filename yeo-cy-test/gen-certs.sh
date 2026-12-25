#!/usr/bin/env bash
# Makes cert.pem and key.pem, a self-signed pair for the HTTPS listener. Neither is in git (.gitignore).
#
# The key is ECDSA P-256 because Chromium and Firefox take no Ed25519 certificate. The server also takes Ed25519 and
# P-384 keys, but no RSA key.
set -euo pipefail
cd "$(dirname "$0")"

openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
  -keyout key.pem -out cert.pem -days 3650 \
  -subj "/CN=localhost" \
  -addext "subjectAltName=DNS:localhost,IP:127.0.0.1"

echo "✓ made cert.pem + key.pem (P-256, CN=localhost, SAN localhost/127.0.0.1)"
