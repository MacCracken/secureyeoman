# Organizational Intent Guide

An organizational intent document describes in a structured form what your organization wants from its agents. Instead of spreading guidance over personality prompts, you write it once:

- **Goals** — what the organization is trying to achieve
- **Signals** — numbers that show how a goal is doing
- **Data Sources** — where the numbers come from
- **Authorized Actions** — which tools agents may use
- **Trade-off Profiles** — speed vs. thoroughness, cost vs. quality, autonomy vs. confirmation
- **Hard Boundaries** — tools agents must never use
- **Policies** — like hard boundaries, but a policy can also only warn
- **Delegation Framework** — decision boundaries per team
- **Context** — stable facts (org name, industry, environment)

> **Only the TypeScript gateway applies intent documents.** `sy-core` stores them, shows them and lets you activate one, but does not put them into the prompt, does not check tool calls against them and does not refresh signals in the background. It reads a signal when you ask for its value. Everything below from [Prompt Injection](#prompt-injection) on describes the gateway, unless it says otherwise.

## Enabling

Turn on **Administration → Security → Organization**. The **Intent** switch below it shows the tab **Organization → Intent**; **Intent Document Editor** adds an editor to that tab.

On the TypeScript gateway you can also set it in `secureyeoman.yaml`. Restart the gateway after you change this setting; the intent routes exist only when it was on at the start.

```yaml
security:
  allowOrgIntent: true   # default: false
```

## Creating an Intent Document

### Via REST API

```bash
curl -X POST http://localhost:18789/api/v1/intent \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "ACME Org Intent Q1 2026",
    "goals": [
      {
        "id": "grow-arr",
        "name": "Grow ARR to $5M",
        "description": "Increase annual recurring revenue through new logos and expansion",
        "priority": 1,
        "successCriteria": "Monthly ARR reporting shows $5M run rate",
        "ownerRole": "ceo",
        "skills": ["revenue-analyzer"],
        "signals": ["arr-signal"]
      }
    ],
    "signals": [
      {
        "id": "arr-signal",
        "name": "Monthly ARR",
        "dataSources": ["billing-api"],
        "direction": "below",
        "threshold": 4500000,
        "warningThreshold": 5000000
      }
    ],
    "dataSources": [
      {
        "id": "billing-api",
        "name": "Billing API",
        "type": "http",
        "connection": "https://billing.internal/api/arr/current"
      }
    ],
    "tradeoffProfiles": [
      {
        "id": "default",
        "name": "Balanced",
        "speedVsThoroughness": 0.5,
        "costVsQuality": 0.6,
        "autonomyVsConfirmation": 0.4,
        "isDefault": true
      }
    ],
    "hardBoundaries": [
      {
        "id": "no-mail",
        "rule": "tool: gmail_send",
        "rationale": "Agents must not send mail to customers"
      }
    ],
    "delegationFramework": {
      "tenants": [
        {
          "id": "engineering",
          "principle": "Agents act as a senior engineer; escalate architectural decisions",
          "decisionBoundaries": [
            "Can merge PRs under 500 lines with passing CI",
            "Cannot change infrastructure or deploy to production without human approval"
          ]
        }
      ]
    },
    "context": [
      { "key": "orgName", "value": "ACME Corp" },
      { "key": "industry", "value": "SaaS" },
      { "key": "dataRegion", "value": "EU" }
    ]
  }'
```

### Activating an Intent

```bash
# List available intent docs
curl -H "Authorization: Bearer $TOKEN" http://localhost:18789/api/v1/intent

# Activate the one you want
curl -X POST -H "Authorization: Bearer $TOKEN" \
  http://localhost:18789/api/v1/intent/{id}/activate
```

Only one document is active at a time.

## Prompt Injection

When an intent document is active, the gateway adds these sections to the system prompt of the personality, before the skill instructions:

```text
## Organizational Goals
### Grow ARR to $5M (priority 1)
Increase annual recurring revenue...
Success criteria: Monthly ARR reporting shows $5M run rate
Signals:
  - Monthly ARR is approaching threshold (4700000 vs 5000000) [warning]

## Organizational Context
orgName: ACME Corp
industry: SaaS

## Trade-off Profile
Active profile: **Balanced**
- Speed vs Thoroughness: 50% thoroughness preference
- Cost vs Quality: 60% quality preference
- Autonomy vs Confirmation: 40% confirmation preference

## Decision Boundaries
[engineering] Agents act as a senior engineer; escalate architectural decisions
  - Can merge PRs under 500 lines with passing CI
  - Cannot change infrastructure or deploy to production without human approval
```

Goals are sorted by `priority`, 1 first. The skills named in the `skills` of a goal are always part of the prompt with their full instructions, also when your message does not match them. The hard boundaries themselves are not in the prompt; they are checked when a tool is called.

A goal with `activeWhen` never becomes active if its expression needs a value: the gateway evaluates the expression without any.

## Signal Monitoring

The gateway reads each signal from the first of its `dataSources`, every 5 minutes (`intent.signalRefreshIntervalMs`). Only data sources of the type `http` work: the address is fetched with `GET`, without credentials, and must answer with a JSON number or an object like `{ "value": 4700000 }`. For all other types (`mcp_tool`, `postgres`, `prometheus`, `custom`) the value is "unavailable".

Read the current value of a signal with `GET /api/v1/intent/signals/{signalId}/value`. This works on both servers. `sy-core` fetches the address at that moment and answers `502` when it gets no number, `404` when the signal has no data source and `501` for a data source that is not of the type `http`.

Signal status, with `direction: below` (`above` works the other way round):

- `healthy` — not below `warningThreshold`, or, on the gateway, no value available
- `warning` — below `warningThreshold`
- `critical` — below `threshold`

When a signal gets worse, the enforcement log gets an entry `intent_signal_degraded`.

## Hard Boundaries

The gateway checks the hard boundaries before a personality uses a tool in the chat. The checked text is always `call tool: <tool name>`, not what the tool is used for. So write rules about tool names:

| Prefix | Blocks |
|--------|--------|
| `tool: <name>` | Tools whose name contains the text |
| `deny: <phrase>` | Calls whose text `call tool: <tool name>` contains the phrase |
| (none) | Same as `deny:` |

Upper and lower case do not matter. When a boundary is violated, the tool is not called, the model gets a message that starts with `[BLOCKED]`, and the enforcement log gets an entry `boundary_violated`.

Tool calls of sub-agents and of workflows are not checked.

## Policies

`policies` use the same rules. `enforcement` is `block` (default) or `warn`; `warn` only writes `policy_warn` to the enforcement log. A boundary or policy can also have a `rego` text for an OPA server, see [AI Governance](../security/ai-governance.md).

## Authorized Actions

As soon as one entry of `authorizedActions` names `mcpTools`, all tools that no entry names are blocked in the chat, also the ones that have nothing to do with this action. `requiredRole`, `conditions` and the `authorizedActions` of a goal are stored but not checked.

## Trade-off Profiles

The profile is part of the prompt and is guidance for the model only. It tells the model:

- How much to invest in research vs. acting quickly
- Whether to use cheaper models or prefer quality
- When to ask for confirmation vs. acting autonomously

Only one profile is used: the one with `isDefault: true`, or the first. You can have multiple profiles and switch the default by updating the document.

## Enforcement Log

Violated boundaries and policies, signals that get worse and goals that start or end are written to the enforcement log. Query via:

```bash
# All events
GET /api/v1/intent/enforcement-log

# Filtered
GET /api/v1/intent/enforcement-log?eventType=boundary_violated&limit=50
GET /api/v1/intent/enforcement-log?itemId=no-mail&since=1700000000000
```

Or view in **Organization → Intent → Enforcement Log** in the dashboard. A tool blocked by `authorizedActions` is in the audit log instead, as `intent_action_blocked`.

## Configuration Reference

For the TypeScript gateway:

```yaml
security:
  allowOrgIntent: true   # master toggle

intent:
  signalRefreshIntervalMs: 300000      # 5 minutes (default)
  opaAddr: http://localhost:8181       # optional OPA server, or the variable OPA_ADDR
```

`intent.filePath` is accepted but not used; create documents through the API or the dashboard.

The MCP service contains `intent_` tools, but does not offer them: `MCP_EXPOSE_ORG_INTENT_TOOLS` has no effect.

## API Reference

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/intent` | List all intent docs (metadata) |
| `POST` | `/api/v1/intent` | Create new intent doc |
| `GET` | `/api/v1/intent/active` | Get active intent doc |
| `GET` | `/api/v1/intent/:id` | Get full intent doc |
| `PUT` | `/api/v1/intent/:id` | Update intent doc |
| `DELETE` | `/api/v1/intent/:id` | Delete intent doc |
| `POST` | `/api/v1/intent/:id/activate` | Set as active intent |
| `GET` | `/api/v1/intent/enforcement-log` | Query enforcement log |
| `GET` | `/api/v1/intent/signals/:id/value` | Read signal value |
| `GET` | `/api/v1/intent/:id/goals/:goalId/timeline` | When a goal started and ended |
