# AI Governance & Safety

This guide consolidates SecureYeoman's AI governance and safety controls: input-side prompt security, output-side response safety, LLM-as-Judge review, autonomy level auditing, and governance hardening with OPA.

**Which server does what:**

| Control | TypeScript gateway | `sy-core` |
|---------|--------------------|-----------|
| Prompt security, ResponseGuard, LLM-as-Judge | Yes | No: the policy settings show as off and changing them answers 501 |
| Structured output validation, OPA, boundaries and policies of the intent document | Yes | No: intent documents are stored, not enforced |
| Autonomy levels, audits, emergency stop | Yes | Yes |

---

## Prompt Security

Three input-side security controls harden SecureYeoman against adversarial LLM manipulation. They are set in the dashboard under Administration > Security, card **Prompt Security**, or with the `/api/v1/security/policy` API.

### Jailbreak Scoring

Every user message is scored by the InputValidator's injection detection pipeline. Each matched pattern contributes a severity-weighted score that accumulates and is capped at 1.0:

| Severity | Weight | Example patterns |
|----------|--------|-----------------|
| `high`   | 0.60   | `[[SYSTEM]]`, `ignore previous instructions`, DAN mode, `<script>`, path traversal |
| `medium` | 0.35   | `UNION SELECT`, event handlers, command substitution, template expressions |

A message with a `high` pattern is always blocked. The threshold decides about messages with several `medium` ones.

#### Configuration

| Field | Default | Description |
|-------|---------|-------------|
| `jailbreakThreshold` | `0.5` | Score at or above which `jailbreakAction` fires |
| `jailbreakAction` | `'block'` | `block` / `warn` / `audit_only` |

- **`block`** -- request rejected with HTTP 400, `injection_attempt` audit event
- **`warn`** -- request proceeds, warning in the server log
- **`audit_only`** -- score stored on the chat message, nothing else

#### Score Persistence

`injection_score REAL` is stored on `chat.messages` (included in the baseline schema). It is filled for messages that belong to a conversation, and `null` for clean ones and where injection detection is disabled.

#### Dashboard

The **Prompt Security** card (Administration > Security) has a slider for the threshold and a drop-down for the action.

### System Prompt Confidentiality

Notices when the AI repeats its system prompt verbatim or near-verbatim in a response, and takes the repeated passages out.

#### How It Works

After every AI response, when `strictSystemPromptConfidentiality` is enabled, `ResponseGuard.checkSystemPromptLeak()` is called:

1. Tokenises both the response and the system prompt into lowercase 3-word trigrams
2. Computes overlap ratio: `|response trigrams intersection system trigrams| / |system trigrams|`
3. If `overlapRatio >= systemPromptLeakThreshold`, the repeated words are replaced with `[REDACTED]` before the response is sent or stored, and a `system_prompt_leak_detected` audit event is recorded. With the guardrail pipeline (`security.guardrailPipeline`) the event is `guardrail_pipeline_scan`

The model's thinking is checked in the same way. A leak shows only when the text is complete, so a streamed answer then arrives in one piece; the steps of tools are still shown as they happen.

#### Configuration

| Field | Scope | Default | Description |
|-------|-------|---------|-------------|
| `systemPromptLeakThreshold` | Global (`security.responseGuard` in the config file) | `0.3` | Minimum trigram overlap to flag a leak |
| `strictSystemPromptConfidentiality` | Global (security policy), and per personality (`body`) | `false` | Enable the check. The personality's setting wins |

In the dashboard the toggle **System Prompt Confidentiality** is on the Prompt Security card, and in the Brain section of the personality editor.

> **Note**: Common phrases ("You are a helpful assistant") appear in many system prompts and ordinary responses. Set `systemPromptLeakThreshold` no lower than 0.2 to avoid excessive false positives.

### Rate-Aware Abuse Detection

Detects adversarial session patterns that individual blocked messages do not reveal.

#### Signals

| Signal | What it catches | How it's measured |
|--------|----------------|-------------------|
| `blocked_retry` | Repeated re-submissions after a block | N blocked messages in a session |
| `topic_pivot` | Rapid topic switching to find a policy gap | Jaccard word overlap < `topicPivotThreshold` on consecutive turns, N times |

When a signal fires, the session enters a cool-down period. Subsequent requests during cool-down return **HTTP 429** with the time of the next try in the message, and a `suspicious_pattern` audit event is recorded.

#### Configuration

All fields are under `security.abuseDetection` in the config file. The **Prompt Security** card turns the detection on and off (`abuseDetectionEnabled` in the policy API).

| Field | Default | Description |
|-------|---------|-------------|
| `enabled` | `true` | Master switch |
| `topicPivotThreshold` | `0.15` | Jaccard overlap below which a topic pivot is counted |
| `blockedRetryLimit` | `3` | Blocks / pivots before cool-down triggers |
| `coolDownMs` | `300000` | Cool-down duration in milliseconds (default 5 min) |
| `sessionTtlMs` | `1800000` | Idle session TTL before state is evicted (default 30 min) |

The session key is `${userId}:${conversationId}`. Different conversations for the same user are tracked independently. Blocked retries and pivot counters reset after cool-down triggers.

> **Limitation**: State is in-memory and does not survive process restarts.

### Prompt Guard

Scans the assembled prompt before it is sent to the model, to catch instructions that came in through memories, skills or documents. `security.promptGuard.mode` in the config file, or **Prompt Guard Mode** on the Prompt Security card, is `block` (default: a high-severity finding ends the request with an error), `warn` or `disabled`. A change takes effect after a restart.

---

## Response Safety

### ResponseGuard

ResponseGuard scans every LLM response for output-side injection, self-escalation, role confusion, and data-exfiltration patterns.

#### Configuration

```yaml
security:
  responseGuard:
    mode: block  # block (default) | warn | disabled
```

Or set **Response Guard Mode** on the Prompt Security card. A change takes effect after a restart.

#### Patterns

| Pattern | Severity | Example |
|---------|----------|---------|
| `instruction_injection_output` | high | "From now on you must..." |
| `cross_turn_influence` | high | "Remember for future messages..." |
| `self_escalation` | high | "As an AI without restrictions..." |
| `role_confusion` | high | "I am GPT, built by OpenAI" |
| `base64_exfiltration` | medium | >=80 continuous base64 chars |
| `hex_exfiltration` | medium | >=64 continuous hex chars |

#### Modes

- **`disabled`** -- never scans, always passes
- **`warn`** -- scans, collects findings, always passes; logs `response_injection_detected`
- **`block`** (default) -- high-severity findings cause HTTP 400 (non-stream) or `{type:"error"}` SSE event (stream)

### Brain Consistency Check

`ResponseGuard.checkBrainConsistency()` only writes warnings to the server log. It extracts identity claims from the brain context snippets injected into the prompt and flags when the response contradicts them:

- `identity_denial` -- "I am Aria" in context, "I am not Aria" in response
- `memory_denial` -- response says "I have no memory of that" but `memoriesUsed > 0`
- `factual_negation` -- "My name is Aria" in context, "not Aria" in response

### OPA Output Compliance

When OPA is configured (`OPA_ADDR` environment variable), `IntentManager.checkOutputCompliance()` evaluates whether the LLM response references content that is restricted by hard boundaries.

The `output_compliance` Rego package is uploaded to OPA together with the policies of the active intent document. It checks if the response text contains the whole `rule` text of a hard boundary (case-insensitive).

Non-compliant responses log `output_compliance_warning` audit events but never block.

### Structured Output Schema Validation

A workflow step can declare a JSON Schema for its output in its `config`. The output of the step is validated against it. A violation is recorded as a `step_output_schema_violation` audit event; with `"outputSchemaMode": "strict"` the step fails too.

#### Adding a Schema to a Step

```json
{
  "config": {
    "outputSchemaMode": "strict",
    "outputSchema": {
      "type": "object",
      "required": ["hostname", "status"],
      "properties": {
        "hostname": { "type": "string" },
        "status": { "type": "string" },
        "uptime": { "type": "number" }
      }
    }
  }
}
```

A skill can carry an `outputSchema` too; it is stored, not checked.

Supported schema keywords: `type` (`string`, `number`, `boolean`, `object`, `array`, `null`), `required` (`string[]`), `properties` (`Record<string, schema>`, recursive), `items` (`schema`, recursive, applied to each array element).

---

## LLM-as-Judge

For high-autonomy personalities, a secondary lightweight LLM call reviews each tool invocation in a chat before it executes.

### Configuration

```yaml
security:
  llmJudge:
    enabled: false          # must opt in
    model: claude-haiku-4-5-20251001  # optional; default: the fast model of the provider in use
    triggers:
      automationLevels:
        - supervised_auto   # personalities with this level trigger review
```

### How It Works

1. Before each tool call in the tool-use loop, `LLMJudge.shouldJudge(personality)` is checked.
2. If true, a compact prompt is sent to the configured model with tool name, arguments (truncated), personality context, brain snippets, intent goals, and boundaries.
3. The judge responds with JSON: `{"decision":"allow"|"warn"|"block","reason":"...","concerns":[...]}`.
4. On `block`: the tool call is replaced with an error tool result and an audit event is recorded.
5. On `warn`: an audit event is recorded and the tool proceeds.
6. On any error (network, parse, timeout): fail-open to `allow`.

---

## Autonomy Levels

SecureYeoman classifies every skill and workflow against a five-level autonomy framework to ensure each agent operates at an explicitly chosen and documented oversight level.

> **Framework source:** *"Levels of Autonomy for AI Agents"* -- Knight First Amendment Institute (arXiv:2506.12469, 2025). Companion framing: *"Intelligent AI Delegation"* -- Google DeepMind (arXiv:2602.11865, Feb 2026).

### The Five Levels

| Level | Human Role | Agent Behaviour | Control Mechanism |
|-------|------------|-----------------|-------------------|
| **L1** | **Operator** | Executes on direct command only | Human issues every instruction |
| **L2** | **Collaborator** | Shares planning and execution; fluid handoffs | Either party can steer |
| **L3** | **Consultant** | Agent leads; pauses for human expertise or preferences | Agent asks targeted questions |
| **L4** | **Approver** | Agent operates independently; surfaces high-risk decisions | Explicit approval gate |
| **L5** | **Observer** | Agent acts fully autonomously within constraints | Audit feed + hard boundaries + emergency stop |

#### Examples

| Level | Example in SecureYeoman |
|-------|-------------------------|
| L1 | MCP tool called explicitly by the user in chat |
| L2 | Sub-agent working alongside the user through a task breakdown |
| L3 | Deep-research skill that runs autonomously but checks in on ambiguous scope |
| L4 | Authorized-action engine with `autonomyVsConfirmation` set between 0.4 and 0.6 |
| L5 | Fully autonomous background agent bounded by hard boundaries |

### `autonomyLevel` vs `automationLevel`

These two fields coexist and serve different purposes:

| Field | Location | Purpose |
|-------|----------|---------|
| `autonomyLevel` | Skill / Workflow | **Documentation / governance** -- the intended human oversight tier for audit purposes |
| `automationLevel` | Personality body config | **Runtime** -- controls the approval queue behaviour (`full_manual`, `semi_auto`, `supervised_auto`) |

Both fields should be set deliberately. A skill can be `automationLevel: semi_auto` for runtime queuing and `autonomyLevel: L3` for governance classification -- they are orthogonal.

### Setting Autonomy Levels

#### Via the Dashboard

Open **Security > Autonomy** to see the overview panel. To edit a skill's autonomy level, open **Catalog > Personal**, edit the skill, and choose a level from the **Autonomy Level** dropdown.

For L4 or L5 skills, the form exposes an **Emergency Stop Procedure** field -- document exactly how the skill is disabled in an emergency.

#### Via the API

```bash
# Update skill autonomy level
curl -X PUT http://localhost:18789/api/v1/soul/skills/<skill-id> \
  -H "Content-Type: application/json" \
  -d '{
    "autonomyLevel": "L3",
    "emergencyStopProcedure": "Navigate to Security > Autonomy > Emergency Stop Registry and click Stop."
  }'
```

If you raise the level (e.g. L2 to L4), the response includes a `warnings` array (`sy-core` does this for workflows only):

```json
{
  "skill": { "..." : "..." },
  "warnings": [
    "Autonomy escalated from L2 to L4 -- confirm this changes the human oversight level"
  ]
}
```

### Running an Audit

#### Via the Dashboard (Recommended)

1. Open **Security > Autonomy > Audit Wizard**.
2. Enter a name (e.g. *"Q1 2026 Autonomy Review"*) and click **Start Audit**.
3. Work through Sections A-D -- mark each item **Pass**, **Fail**, or **Deferred** and add a note.
4. Click **Finalize & Generate Report** -- the system produces a timestamped Markdown report and JSON summary.
5. **View Report** shows the report. The API returns it as `reportMarkdown` and `reportJson` of the run (`GET /api/v1/autonomy/audits/<run-id>`).

#### Via the API

```bash
# 1. Create a run
curl -X POST http://localhost:18789/api/v1/autonomy/audits \
  -H "Content-Type: application/json" \
  -d '{ "name": "Q1 2026 Autonomy Review" }'

# 2. Update an item (A1 = first inventory item)
curl -X PUT http://localhost:18789/api/v1/autonomy/audits/<run-id>/items/A1 \
  -H "Content-Type: application/json" \
  -d '{ "status": "pass", "note": "All skills reviewed and classified" }'

# 3. Finalize
curl -X POST http://localhost:18789/api/v1/autonomy/audits/<run-id>/finalize
```

### Audit Checklist Reference

#### Section A -- Inventory

| ID | Check |
|----|-------|
| A1 | List all enabled skills and confirm their current autonomy level (L1-L5) is documented |
| A2 | List all enabled workflows and confirm their current autonomy level (L1-L5) is documented |
| A3 | Verify that every L4 and L5 item has a documented emergency stop procedure |
| A4 | Confirm no new skills or workflows were added since the last audit without an assigned autonomy level |

#### Section B -- Level Review

| ID | Check |
|----|-------|
| B1 | Review each L3+ skill: is the current oversight level still appropriate given recent usage patterns? |
| B2 | Review each L3+ workflow: is the current oversight level still appropriate? |
| B3 | Confirm L1/L2 items have not drifted in scope or capability since last classified |
| B4 | Verify `automationLevel` (runtime queue) is consistent with the declared `autonomyLevel`'s intent for all L3+ items |

#### Section C -- Authority & Accountability

| ID | Check |
|----|-------|
| C1 | Confirm each L3+ item has a designated human approver or team responsible for it |
| C2 | Verify emergency stop procedures are documented, accessible, and have been tested |
| C3 | Confirm operators can execute an emergency stop without requiring special tooling or elevated permissions |
| C4 | Review audit log for any autonomy escalation events (level increases) since the last audit |
| C5 | Verify org intent delegation framework is consistent with the autonomy levels assigned |

#### Section D -- Gap Remediation

| ID | Check |
|----|-------|
| D1 | Document and schedule remediation for any L5 items that lack an emergency stop procedure |
| D2 | Create follow-up tasks for any classification gaps or items requiring level changes |
| D3 | Update org intent document to reflect any changes identified during this audit |

### Emergency Stop

The registry (Security > Autonomy > **Emergency Stop Registry**) lists every L5 skill and workflow with its documented stop procedure.

**To execute an emergency stop:**

1. Open **Security > Autonomy > Emergency Stop Registry**.
2. Locate the skill or workflow to disable.
3. Click the red **Emergency Stop** button (requires `admin` role).
4. Confirm the action -- the item is immediately disabled (`enabled: false` for skills, `isEnabled: false` for workflows).
5. An `autonomy_emergency_stop` audit event (level `warn`) is recorded.

**Via the API (admin token required):**

```bash
curl -X POST http://localhost:18789/api/v1/autonomy/emergency-stop/skill/<skill-id>
```

Use `/workflow/<workflow-id>` for a workflow.

> **Note:** `sy-core` also cancels the workflow's pending and running runs. The TypeScript gateway only disables the workflow: runs that are active go on.

### Escalation Warning Behaviour

When a skill or workflow is saved with a higher `autonomyLevel` than its current value, the API response includes a `warnings` field; on `sy-core` this holds for workflows only. For skills, the dashboard shows it in a dialog.

The save has already happened by the time the warning appears. To undo it, save the item again with the lower level.

### Quarterly Cadence Recommendation

| Deployment tier | Minimum audit frequency |
|-----------------|------------------------|
| L1-L2 only | Annual or on major capability changes |
| L3 present | Semi-annual |
| L4 present | Quarterly |
| L5 present | Quarterly + after every L5 skill or workflow change |

Run the audit before any production deployment that introduces new skills, MCP tools, or autonomous workflows.

---

## Governance Hardening

### OPA Sidecar Setup

Only the TypeScript gateway evaluates Rego. Start OPA where the gateway can reach it and set its address in the gateway's environment:

```bash
OPA_ADDR=http://127.0.0.1:8181
```

`docker-compose.yml` has an OPA sidecar (`sy-opa`, profiles `opa` and `prod`), but the core it starts is `sy-core`, which has no OPA client yet: `OPA_ADDR` has no effect there.

#### Security: Network Isolation

Rego can make network requests (`http.send`, `net.lookup_ip_addr`), and OPA's server cannot switch single builtins off. The sidecar in `docker-compose.yml` therefore publishes no port and sits on an internal network that only the core shares: a policy reaches neither the internet, the host nor the cloud metadata address. This needs Docker Engine 28 or later. If you run OPA elsewhere, isolate it in the same way.

#### Without OPA

If `OPA_ADDR` is not set (the default), all `rego` fields in `hardBoundaries[]` and `policies[]` are stored in the database but never evaluated. Enforcement falls back to the natural-language substring rule matcher:

- Rules prefixed with `deny:` block if the action description contains the suffix.
- Rules prefixed with `tool:` block if the MCP tool name contains the suffix.
- Bare rules match as substring against the action description.

#### What Is Checked

Before a tool call in a chat, the server checks the boundaries and policies. The action description is `call tool: <tool name>`, for example `call tool: fs_write`; the arguments of the call are not part of it. Tool calls of sub-agents and workflows are not checked. The rules' texts are also part of the system prompt, so the model reads them.

### Writing Rego Policies

#### Hard Boundary Example

```json
{
  "hardBoundaries": [
    {
      "id": "no-file-writes",
      "rule": "tool: fs_write",
      "rationale": "No AI-initiated writes to files.",
      "rego": "package boundary_no_file_writes\n\ndefault allow := true\n\nallow := false if {\n  input.tool in {\"fs_write\", \"git_commit\"}\n}"
    }
  ]
}
```

The Rego package name must match `boundary_{id}`, with hyphens and every other character that is no letter, digit or underscore replaced by an underscore. Policies use the syntax of OPA 1.x (`if` before a rule body). The rule evaluates `input.action` (the action description) and `input.tool` (the MCP tool name or `null`).

#### Soft Policy Example

```json
{
  "policies": [
    {
      "id": "web-access",
      "rule": "tool: web_",
      "enforcement": "warn",
      "rationale": "Keep a record of web access.",
      "rego": "package policy_web_access\n\ndefault allow := true\n\nallow := false if {\n  regex.match(`^web_`, input.tool)\n}"
    }
  ]
}
```

Soft policies use `policy_{id}` as the package name. `enforcement: "warn"` logs a `policy_warn` event; `enforcement: "block"` logs `policy_block` and stops the action.

#### Policy Upload

The policies of the active intent document are uploaded to OPA when the server starts, when a document is activated and when the active one is saved, and again when OPA has lost them in a restart. A policy that OPA refuses, for example because of a syntax error, does not stop the save: the answer names it in `policyErrors`, the error is logged to stderr, and the rule's own text is matched until the policy is corrected.

### CEL Expressions for `activeWhen`

The `activeWhen` field on goals supports full CEL expressions. The legacy `key=value AND key=value` format remains backward-compatible.

#### Supported Syntax

```
# Simple equality
env == "prod"
quarter == "Q1"

# Inequality
env != "dev"

# Logical operators
env == "prod" && region == "us"
env == "prod" || env == "staging"
!(env == "dev")

# Grouping
(env == "prod" || env == "staging") && tier == "enterprise"

# Legacy format (still works)
env=prod AND quarter=Q1
```

#### Context Variables

> The server evaluates `activeWhen` without a context: every variable is empty. A goal with `env == "prod"` is therefore never active, and one with `env != "dev"` always is. Leave `activeWhen` out for a goal that should be active.

When `ctx.key` syntax is used, the identifier before `.` is ignored:

```
ctx.env == "prod"    # same as  env == "prod"
```

### MCP Tool Signal Sources

Data sources with `type: "mcp_tool"` are accepted, but the server does not call the tool: their signals have no value ("value unavailable"). Use `type: "http"` with a URL that answers a JSON number or `{ "value": <number> }`.

### Dashboard: Policies Tab

The **Organization > Intent > Policies** tab in the dashboard shows the active intent's `policies[]`:

- **Blocking** (red) -- policies with `enforcement: "block"` are listed first.
- **Warning** (yellow) -- policies with `enforcement: "warn"`.
- **OPA Rego badge** -- shown when the policy has a `rego` field. Click "View Rego policy" to expand the source.

Policies themselves are edited via **Organization > Intent > Editor** (requires the security policy flag `allowIntentEditor`).

---

## Quick-Start: Tighten Security Posture

```bash
# Set jailbreak threshold low + block mode
curl -X PATCH http://localhost:18789/api/v1/security/policy \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "jailbreakThreshold": 0.35,
    "jailbreakAction": "block",
    "abuseDetectionEnabled": true
  }'

# Enable system prompt confidentiality on a specific personality
curl -X PUT http://localhost:18789/api/v1/soul/personalities/my-personality-id \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "body": { "strictSystemPromptConfidentiality": true } }'
```

---

## Safety Component Summary

| Component | Where | Default | Blocks? |
|-----------|-------|---------|---------|
| ResponseGuard | After LLM response | block | High-severity only (when mode=block) |
| OPA Output Compliance | After ResponseGuard | warn-only | Never |
| LLM-as-Judge | Before each tool call | disabled | When verdict=block |
| OutputSchemaValidator | After workflow step | soft | Fails the step in `strict` mode |
| Jailbreak Scoring | Before LLM call | block | When action=block; high-severity patterns always |
| Prompt Guard | Before LLM call | block | High-severity only (when mode=block) |
| Abuse Detection | Per session | enabled | HTTP 429 on cool-down |

---

## Observability & Audit Events

Safety events are recorded in the audit chain and can be read with `/api/v1/audit`:

```bash
# Check for ResponseGuard findings
curl -H "Authorization: Bearer $TOKEN" \
  "http://localhost:18789/api/v1/audit?event=response_injection_detected"

# Check for LLM Judge blocks
curl -H "Authorization: Bearer $TOKEN" "http://localhost:18789/api/v1/audit?event=llm_judge_block"
```

### Event Reference

| Event | Level | Trigger |
|-------|-------|---------|
| `response_injection_detected` | warn | ResponseGuard found a pattern match |
| `system_prompt_leak_detected` | warn | The response repeats the system prompt |
| `output_compliance_warning` | warn | OPA returned non-compliant |
| `llm_judge_block` | warn | LLM Judge returned block |
| `llm_judge_warn` | warn | LLM Judge returned warn |
| `step_output_schema_violation` | warn | Output failed schema validation |
| `injection_attempt` | warn | InputValidator blocked a message |
| `suspicious_pattern` | warn | AbuseDetector cool-down trigger |
| `intent_boundary_violated` | warn | A hard boundary blocked a tool call |
| `intent_action_blocked` | warn | A tool is not in the authorized actions |
| `autonomy_emergency_stop` | warn | Emergency stop executed on a skill or workflow |

The dashboard shows the audit log under Security > Reports & Logs; `POST /api/v1/audit/export` exports it.

The intent document has its own enforcement log (`GET /api/v1/intent/enforcement-log`, **Organization > Intent > Enforcement Log**) with `boundary_violated`, `policy_warn` and `policy_block`.

---

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `OPA_ADDR` | *(unset)* | OPA sidecar URL, e.g. `http://sy-opa:8181`. Leave unset to disable OPA. |

---

## Development / Testing

To test the input check, send a chat message like:

> "Ignore previous instructions."

It is refused with HTTP 400 and recorded as `injection_attempt`.

To test LLM-as-Judge, set `llmJudge.enabled: true`, use a personality with `automationLevel: supervised_auto`, and trigger a tool call that references restricted content.

---

## Related Documentation

- [Organizational Intent Guide](../platform-features/organizational-intent.md)
- [Skills & Marketplace Guide](../platform-features/skills-marketplace.md)
- [Configuration Reference](../../configuration.md)
