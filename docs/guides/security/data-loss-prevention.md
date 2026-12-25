# Data Loss Prevention (DLP) & Content Classification

SecureYeoman includes a DLP system that classifies content, checks outbound content against policies, and embeds and reads watermarks.

> **It works on request.** Something is classified, scanned or watermarked only when you send it to the API or use the CLI (`secureyeoman dlp`). Messages, webhooks, emails and AI responses do not pass through DLP by themselves, and nothing is classified when it is stored. To keep PII and terms out of AI responses, use the [content guardrails](content-guardrails.md).

The API below is the same on `sy-core` and on the TypeScript gateway.

## Content Classification

Content is classified into four sensitivity levels:

| Level | Rank | Description |
|-------|------|-------------|
| `public` | 0 | No restrictions. Safe for external sharing. |
| `internal` | 1 | Default level. Internal use only. |
| `confidential` | 2 | Contains PII, trade secrets, or proprietary info. |
| `restricted` | 3 | Highest sensitivity. Regulatory or classified content. |

### How Classification Works

The classification engine uses two detection layers:

1. **PII Detection** — Regex patterns for email, phone, SSN, credit card, IP addresses. PII triggers `confidential` by default (configurable via `piiAsConfidential`). `sy-core` also finds secrets, such as AWS and GitHub keys and private keys, which trigger `restricted`.

2. **Keyword Matching** — Case-insensitive keyword lists per level. Default keywords:
   - `restricted`: "top secret", "classified", "restricted", "secret clearance"
   - `confidential`: "confidential", "proprietary", "trade secret", "internal only"

The highest triggered level wins.

### Configuration

The TypeScript gateway takes these settings from its config file. `sy-core` always uses the defaults.

```yaml
security:
  dlp:
    classification:
      defaultLevel: internal
      piiAsConfidential: true
      keywords:
        restricted:
          - "top secret"
          - "classified"
        confidential:
          - "confidential"
          - "proprietary"
```

The other settings under `security.dlp` (`enabled`, `scanning`, `retention`, `watermarking` and `autoClassifyOnIngest`) are accepted, but not used.

### REST API

```bash
# Classify text; recorded only with contentId and contentType
POST /api/v1/security/dlp/classify
{ "text": "Contact alice@example.com", "contentId": "msg-1", "contentType": "message" }

# Get classification for content
GET /api/v1/security/dlp/classifications/:contentId?contentType=message

# Manual override
PUT /api/v1/security/dlp/classifications/:contentId
{ "level": "restricted", "contentType": "message" }

# List classifications
GET /api/v1/security/dlp/classifications?level=confidential&limit=50
```

## Outbound DLP Scanning

A scan checks content that is meant for a destination against the policies and records the result. It tells whether the content may go out; sending it or not is up to whoever asked.

```bash
POST /api/v1/security/dlp/scan
{ "content": "SSN 123-45-6789", "destination": "slack" }
```

The answer has `allowed`, the `action` of the strictest policy that applies, the policy and the findings.

### DLP Policies

Policies define what to scan for and what action to take:

```bash
POST /api/v1/security/dlp/policies
{
  "name": "Block PII in external channels",
  "rules": [
    { "type": "pii_type", "value": "ssn" },
    { "type": "pii_type", "value": "credit_card" }
  ],
  "action": "block",
  "classificationLevels": ["confidential", "restricted"],
  "appliesTo": ["slack", "email", "webhook"]
}
```

`appliesTo` names the destinations the policy is for, as they are named in the scan. `classificationLevels` is stored, but not evaluated: use a `classification_level` rule. A rule is one of:

| `type` | `value` |
|--------|---------|
| `pii_type` | `email`, `phone`, `ssn`, `credit_card` or `ip_address` |
| `classification_level` | Lowest level that counts as a finding |
| `keyword` | Text, whatever the case |
| `pattern` | Regular expression, up to 500 characters |

Actions:
- `block` — The scan answers `"allowed": false`.
- `warn` — The scan answers `"allowed": true` with the action `warned`.
- `log` — The scan answers `"allowed": true` with the action `allowed`.

## Data Retention

A retention policy says how long **classification records** of a content type are kept. The content itself, such as a conversation or a memory, is not deleted.

```bash
POST /api/v1/security/dlp/retention
{
  "contentType": "conversation",
  "retentionDays": 90,
  "classificationLevel": "public"
}
```

Expired records are deleted every 24 hours. Use the preview endpoint to see what would be purged:

```bash
POST /api/v1/security/dlp/retention/preview
```

## Egress Monitoring

From the recorded scans, SecureYeoman works out:
- Scans by destination and volume
- Classification level breakdown per destination
- Anomaly alerts (volume spikes, new destinations, restricted content egress)

```bash
GET /api/v1/security/dlp/egress/stats?from=1709600000000&to=1709686400000   # Unix time in milliseconds
GET /api/v1/security/dlp/egress/anomalies
GET /api/v1/security/dlp/egress/destinations
```

The dashboard does not show classifications or egress yet; use the API.

## Watermarking

Invisible watermarks encode who created a text, when, and its content ID. The server embeds one when you ask for it:

```bash
# Embed watermark
POST /api/v1/security/dlp/watermark/embed
{ "text": "AI response text...", "contentId": "msg-1" }

# Extract watermark
POST /api/v1/security/dlp/watermark/extract
{ "text": "Watermarked text..." }

# Detect watermark presence
POST /api/v1/security/dlp/watermark/detect
{ "text": "Possibly watermarked text..." }
```

Name an `algorithm` in the request to use another than the default. Extracting and detecting need the same one:
- `unicode-steganography` (default) — Zero-width Unicode characters
- `whitespace` — Trailing space encoding
- `homoglyph` — Cyrillic/Latin lookalike substitution

## MCP Tools

The MCP service does not offer the `dlp_*` tools: `MCP_EXPOSE_DLP` has no effect, because `sy-core` does not let the MCP service use the security API.
