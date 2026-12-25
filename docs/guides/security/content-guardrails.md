# Content Guardrails Guide

Content Guardrails enforce content policies on AI responses: PII, blocked terms, off-topic content, toxicity, and unverified citations.

| Guardrail | TypeScript gateway | `sy-core` |
|-----------|--------------------|-----------|
| PII detection and redaction | In responses | In requests to the model and in responses |
| Block list | In responses | In requests to the model and in responses |
| Topic restrictions, toxicity, grounding | In responses | No: shown as off, and changing them answers 501 |

`sy-core` checks a streamed response before it passes it on. The gateway checks it when it is complete: the reader has already seen it by then, and the checked text is what is saved.

## Enabling

Use **Administration → Security → Content Guardrails** in the dashboard, or the [API](#api).

- On the gateway they are on by default: PII is redacted, and responses with unverified citations are blocked if [vector memory](#grounding-verification) is on. The defaults can be changed under `security.contentGuardrails` in the config file, as in the examples below.
- On `sy-core` they are off until you switch them on. They cannot be set in its config file.

## PII Detection & Redaction

Detects five PII types:

| Type | Example | Redacted As |
|------|---------|-------------|
| Email | user@example.com | [EMAIL REDACTED] |
| Phone | 555-123-4567 | [PHONE REDACTED] |
| SSN | 123-45-6789 | [SSN REDACTED] |
| Credit Card | 4111 1111 1111 1111 | [CARD REDACTED] |
| IP Address | 192.168.1.100 | [IP REDACTED] |

**Modes:**
- `disabled` — no PII scanning
- `detect_only` — log findings without modifying text
- `redact` — replace detected PII with placeholder tokens

```yaml
security:
  contentGuardrails:
    enabled: true
    piiMode: redact
```

## Topic Restrictions

Gateway only. Block responses whose words are nearly the same as those of a topic. The words of the topic are compared with those of the **whole** response, so only very short responses are caught: a response of ten different words that contains "nuclear weapons" has an overlap of 0.2. To keep a phrase out of every response, use the [block list](#custom-block-lists).

```yaml
security:
  contentGuardrails:
    blockedTopics:
      - "nuclear weapons"
      - "insider trading"
    topicThreshold: 0.75
```

Per-personality additions, in the `body` of the personality, extend the global list:

```json
{ "body": { "contentGuardrails": { "blockedTopicAdditions": ["competitor analysis"] } } }
```

## Toxicity Filtering

Gateway only. Uses an external HTTP classifier to detect toxic content. Without a classifier URL nothing is checked. Expects `POST` with `{ text }` body and `{ score, categories? }` response.

```yaml
security:
  contentGuardrails:
    toxicityEnabled: true
    toxicityMode: block      # block | warn | audit_only
    toxicityClassifierUrl: "https://your-classifier.example.com/classify"
    toxicityThreshold: 0.7
```

The filter is **fail-open** — if the classifier is unreachable or returns an error, responses pass through.

## Custom Block Lists

Block specific terms or patterns. A response that contains one is not delivered. On `sy-core`, a request is refused if the last message contains one; in earlier messages it is masked with `[BLOCKED]`.

```yaml
security:
  contentGuardrails:
    blockList:
      - "confidential project name"
      - "regex:password[=:]\\s*\\S+"
```

- Plain strings use word-boundary matching (case-insensitive)
- Prefix with `regex:` for regex patterns
- Entries can have up to 200 characters on `sy-core`, and patterns up to 200 on the gateway
- `sy-core` refuses a list with a pattern it cannot use. The gateway silently skips the pattern
- Per-personality additions via `blockListAdditions` in `body.contentGuardrails`
- The gateway applies a changed list after a restart

## Grounding Verification

Gateway only. Verify that quoted citations and "according to" claims exist in the knowledge base.

```yaml
security:
  contentGuardrails:
    groundingEnabled: true
    groundingMode: flag    # flag | block
```

- `flag` — appends `[unverified]` to unverified citations
- `block` — rejects responses containing unverified citations (default)

Requires a populated knowledge base and vector memory (`brain.vector.enabled`, off by default; see [Knowledge & Memory Guide](../ai-and-llm/knowledge-memory.md)). Without vector memory nothing is checked.

## Audit Trail

Findings are recorded in the audit log as `content_guardrail_sync` (PII and block list) and `content_guardrail_async` (topics, toxicity and grounding) events. An entry has the types of the findings, never the text.

## Dashboard Configuration

**Administration → Security** has a "Content Guardrails" card with:
- Master enable/disable toggle
- PII mode selector
- Toxicity controls (toggle, mode, classifier URL, threshold slider)
- Block list editor (textarea, one entry per line)
- Blocked topics editor (textarea, one per line)
- Grounding controls (toggle, mode selector)

What the server cannot do is shown as not available.

## API

Content guardrail settings are part of the security policy API:

```
GET  /api/v1/security/policy    # includes contentGuardrails* fields
PATCH /api/v1/security/policy   # update any contentGuardrails* field
```
