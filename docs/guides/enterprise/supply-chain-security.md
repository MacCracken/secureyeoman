# Supply Chain Security Guide

The `secureyeoman` command has tools for SBOM generation, release verification, compliance mapping, and tracking of dependency changes. They work on local files and need no server. They read the npm packages of a project; the Rust crates of `sy-core` are not included.

## SBOM Generation

Generate a CycloneDX 1.5 Software Bill of Materials:

```bash
# Generate SBOM to stdout
secureyeoman sbom generate

# Write to file
secureyeoman sbom generate --output sbom.cdx.json

# Include dev dependencies
secureyeoman sbom generate --include-dev

# Specify custom root directory
secureyeoman sbom generate --dir /path/to/project
```

The SBOM is automatically generated and attached to every GitHub Release.

## Release Verification

Verify the integrity of downloaded binaries:

```bash
# Download binary, checksums and signature bundle
VERSION=<release tag>
URL="https://github.com/MacCracken/secureyeoman/releases/download/$VERSION"
curl -fLO "$URL/secureyeoman-$VERSION-linux-x64"
curl -fLO "$URL/SHA256SUMS"
curl -fLO "$URL/secureyeoman-$VERSION-linux-x64.sigstore.json"

# Verify checksum
secureyeoman verify "secureyeoman-$VERSION-linux-x64"

# JSON output for automation
secureyeoman verify "secureyeoman-$VERSION-linux-x64" --json
```

### Manual checksum verification

```bash
sha256sum -c SHA256SUMS --ignore-missing
```

The checksum file comes from the same place as the binary, so it only shows that the download is intact. The signature shows that this repository's release workflow built it.

### Cosign signature verification

Every binary, and the migrations archive, has a `.sigstore.json` bundle. It holds the signature, the certificate and the transparency log entry:

```bash
cosign verify-blob \
  --bundle "secureyeoman-$VERSION-linux-x64.sigstore.json" \
  --certificate-identity-regexp '^https://github.com/MacCracken/secureyeoman/' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  "secureyeoman-$VERSION-linux-x64"
```

Releases up to 0.5.5 carry a `.sig` and a `.cert` file instead: replace `--bundle` with `--signature <file>.sig --certificate <file>.cert`.

From the release after 0.5.5 on, SecureYeoman checks the checksum and this bundle in one step. It runs cosign, which has to be on the `PATH`:

```bash
secureyeoman verify "secureyeoman-$VERSION-linux-x64" --cosign
```

## Compliance Framework Mapping

View how SecureYeoman features map to regulatory compliance controls:

```bash
# Show coverage summary for all frameworks
secureyeoman sbom compliance

# Detailed mapping for a specific framework
secureyeoman sbom compliance --framework nist-800-53
secureyeoman sbom compliance --framework soc2
secureyeoman sbom compliance --framework iso27001
secureyeoman sbom compliance --framework hipaa
secureyeoman sbom compliance --framework eu-ai-act

# JSON output for integration with compliance tools
secureyeoman sbom compliance --json
```

### Supported Frameworks

| Framework | Controls Mapped | Description |
|-----------|----------------|-------------|
| NIST SP 800-53 Rev 5 | 23 | US federal information security standard |
| SOC 2 Type II | 14 | Trust Services Criteria (AICPA) |
| ISO 27001:2022 | 14 | International information security management |
| HIPAA Security Rule | 13 | US healthcare data protection |
| EU AI Act | 9 | European AI regulation |

Each mapping entry includes:
- **Control ID**: The framework-specific control identifier
- **Feature**: The SecureYeoman capability that satisfies the control
- **Evidence**: Source file or module providing the evidence
- **Status**: `implemented`, `partial` (something is missing or left to the operator) or `not implemented`. The coverage of a framework counts only what is `implemented`

The mapping is a fixed list in the program. It describes the TypeScript gateway and does not check your installation.

## Dependency Provenance Tracking

Monitor your dependency tree for supply chain risks:

```bash
# Check for changes since baseline
secureyeoman sbom deps

# Update baseline after accepting changes
secureyeoman sbom deps baseline

# JSON output for CI integration
secureyeoman sbom deps --json
```

### Risk Levels

| Level | Category | Description |
|-------|----------|-------------|
| CRITICAL | Registry change | Package resolved from different registry |
| CRITICAL | Integrity mismatch | Hash changed without version bump |
| HIGH | Bulk new deps | >10 new production dependencies at once |
| MEDIUM | New dependency | New production dependency added |
| MEDIUM | Major version bump | Semver major version change |
| INFO | New dev dependency | New development dependency |

### CI Integration

Add dependency tracking to your CI pipeline:

```yaml
- name: Check dependency provenance
  run: secureyeoman sbom deps --json
  # Exits non-zero on critical/high alerts
```

## Docker Image Verification

The published image is signed by the release workflow. Verify it with cosign 3 or later:

```bash
cosign verify ghcr.io/maccracken/secureyeoman:<version> \
  --certificate-identity-regexp '^https://github.com/MacCracken/secureyeoman/' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

It is built on `ghcr.io/maccracken/agnosticos`, referenced by version tag and not by digest.

## SLSA Provenance

Every release includes SLSA provenance attestations generated by GitHub Actions. Verify with:

```bash
gh attestation verify "secureyeoman-$VERSION-linux-x64" --repo MacCracken/secureyeoman
```
