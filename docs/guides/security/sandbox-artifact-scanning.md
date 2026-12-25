# Sandbox Artifact Scanning Guide

SecureYeoman can scan a text or a file for malicious code, secrets and dangerous data. This guide covers the configuration, the scanners, CLI usage, and the API.

> **Nothing is scanned by itself.** The output of code that the server runs is returned without a scan. You start each scan over the CLI or the API.
>
> Only the TypeScript gateway can scan. `sy-core` shows the scans that the gateway recorded; scanning answers 501.

## Configuration

The policy decides which verdict a scan gets. It is part of the security config:

```yaml
security:
  sandboxArtifactScanning:
    blockThreshold: critical
    quarantineThreshold: high
    maxFindingsBeforeQuarantine: 50
```

- `blockThreshold` — Severity from which the verdict is `block` (default: `critical`)
- `quarantineThreshold` — Severity from which the verdict is `quarantine` (default: `high`)
- `maxFindingsBeforeQuarantine` — Number of findings from which the verdict is `quarantine`, whatever their severity (default: `50`)
- `failOpen` — Verdict when the scan itself fails: `pass` if `true`, `quarantine` if `false` (default: `false`)

`enabled`, `maxArtifactSizeBytes`, `redactSecrets` and `intentScoreQuarantineThreshold` are accepted, but do not change the result of a scan.

## Verdicts

- **pass** — nothing found, or only notes
- **warn** — findings below the quarantine threshold
- **quarantine** — suspicious
- **block** — critical

The verdict is information for you. SecureYeoman does not store, change or delete what you scanned, whatever the verdict.

## Scanners

The code scanner and the secrets scanner read the first 10,000 characters of each line. What comes after them, for example in minified code, is not checked.

### Code Scanner

Static analysis for 23 threat patterns across 8 categories:

- Command injection (`eval`, `exec`, backticks)
- Data exfiltration (network calls with sensitive data)
- Privilege escalation (`sudo`, `chmod`, `/proc`)
- Supply chain attacks (package installation, dynamic `require`, `curl` piped into a shell)
- Obfuscation (hex escapes, `String.fromCharCode`, `atob`)
- SQL injection (concatenated and template queries)
- Filesystem access (sensitive paths, startup files)
- Reverse and bind shells

### Secrets Scanner

18 patterns for secrets and PII:

- API keys: AWS, GCP, GitHub, Stripe, Slack
- Credentials: passwords, Bearer tokens, JWTs
- Private keys (PEM format)
- PII: email, SSN, credit card numbers
- Connection strings (database URLs)

### Data Scanner

Binary and structural analysis:

- Embedded executables (ELF, PE, Mach-O, Java, WebAssembly)
- Polyglot file detection (magic bytes vs. declared type)
- Serialization attacks (Python pickle, Java, PHP, YAML `!!python/`)
- Payloads over 50 MB
- Formula injection in CSV/JSONL, if the type says that it is one of these

The CLI and the API take text. Binary files are read as text, so executables and pickles in them are not recognized reliably.

## CLI Usage

```bash
# Scan a file
secureyeoman sandbox scan myfile.js

# Scan from stdin
cat suspicious.py | secureyeoman sandbox scan -

# Say what it is, and where it came from
secureyeoman sandbox scan report.csv --type text/csv --source import

# Show current policy
secureyeoman sandbox policy

# List the built-in threat patterns
secureyeoman sandbox threats

# View scan statistics
secureyeoman sandbox stats

# JSON output
secureyeoman sandbox stats --json
```

`secureyeoman sandbox quarantine list|approve|delete` manages quarantined items. The list is empty, because no scan puts anything into quarantine.

## Dashboard

**Security → Risk → Sandbox Scanning** shows:

- **Stats Cards** — Total scans, quarantined, blocked, passed counts
- **Policy Banner** — The current policy
- **Quarantine Table** — Always empty, see above
- **Threat Intelligence Panel** — The built-in threat patterns. They are a reference; scans do not use them
- **Recent Scans** — Scan history with verdict and severity

## API Endpoints

| Method | Path | Purpose | `sy-core` |
|--------|------|---------|-----------|
| POST | `/api/v1/sandbox/scan` | Scan `{ content, type, sourceContext }` | 501 |
| GET | `/api/v1/sandbox/scans` | List scan history | Yes |
| GET | `/api/v1/sandbox/scans/stats` | Aggregated statistics | Yes |
| GET | `/api/v1/sandbox/scans/:id` | Scan record details | Yes |
| GET | `/api/v1/sandbox/quarantine` | List quarantined items | 501 |
| GET | `/api/v1/sandbox/quarantine/:id` | Quarantine entry details | No |
| POST | `/api/v1/sandbox/quarantine/:id/approve` | Mark as approved | 501 |
| DELETE | `/api/v1/sandbox/quarantine/:id` | Permanently delete | 501 |
| GET | `/api/v1/sandbox/threats` | Built-in threat patterns | Empty |
| GET | `/api/v1/sandbox/policy` | Current policy | Says that scanning is off |

The endpoints need the permission `sandbox:read`, `sandbox:write` or, for a scan, `sandbox:execute`. Of the built-in roles only `admin` has them.
