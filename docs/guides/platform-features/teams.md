# Teams — Dynamic Auto-Manager Agent Teams

[ADR 004 — Agents & Orchestration](../../adr/004-agents-and-orchestration.md)

A **Team** is a dynamic multi-agent coordinator: instead of a pre-wired delegation graph (like Swarms), a coordinator LLM reads team member descriptions and decides who to assign each task to at runtime.

---

## Concepts

| Concept | Swarm | Team |
|---------|-------|------|
| Topology | Pre-wired (roles + strategy) | Dynamic (coordinator decides) |
| Assignment | Deterministic per role | LLM-assigned per run |
| Use case | Reproducible pipelines | Open-ended tasks |
| Parallelism | Strategy-controlled | Automatic when multiple assigned |

---

## Prerequisites

Switch on **Sub-Agent Delegation** in **Administration → Security**. Without it, `sy-core` refuses a run with `403`; on the gateway the run starts and then fails, because no member can work.

On `sy-core` the members answer through the AI gateway at `HOOSH_URL` and have no tools, as in [swarms](swarms.md#concepts).

---

## Builtin Teams

Three teams are there from the start. They cannot be changed or deleted:

| Name | Members | Coordinator |
|------|---------|-------------|
| `Full-Stack Development Crew` | researcher, coder, reviewer, spec-engineer | researcher |
| `Research Team` | researcher, analyst | researcher |
| `Security Audit Team` | analyst, reviewer, spec-engineer | analyst |

---

## CLI Usage

```bash
# List all teams
secureyeoman crew list

# Show a team
secureyeoman crew show <id>

# Run a team on a task (waits up to 2 minutes for the result; --timeout <ms> changes that)
secureyeoman crew run <id> "Analyze the security posture of our API gateway"

# Import a team from YAML
secureyeoman crew import my-team.yaml

# Export a team to YAML
secureyeoman crew export <id>
secureyeoman crew export <id> --out team.yaml
```

---

## YAML Format

```yaml
name: "Full-Stack Development Crew"
description: "A crew for end-to-end feature development"
members:
  - role: "Backend Engineer"
    profileName: coder
    description: "Implements APIs and database logic"
  - role: "Reviewer"
    profileName: reviewer
    description: "Reviews code for quality and security"
  - role: "Spec Engineer"
    profileName: spec-engineer
    description: "Writes technical specifications"
coordinatorProfileName: researcher  # optional; only used by sy-core
```

The dashboard has no page for teams. Import with:
```bash
secureyeoman crew import my-team.yaml
```

---

## REST API

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/agents/teams` | List teams |
| POST | `/api/v1/agents/teams` | Create team |
| GET | `/api/v1/agents/teams/:id` | Get team |
| PUT | `/api/v1/agents/teams/:id` | Update team |
| DELETE | `/api/v1/agents/teams/:id` | Delete team |
| POST | `/api/v1/agents/teams/:id/run` | Start a team run (202) |
| GET | `/api/v1/agents/teams/:id/runs` | List the runs of a team (supports `limit`, `offset`; `sy-core` only) |
| GET | `/api/v1/agents/teams/runs/:runId` | Get run status |

### Start a run

```http
POST /api/v1/agents/teams/team-123/run
Content-Type: application/json

{
  "task": "Audit the authentication module for security vulnerabilities",
  "context": "Focus on JWT handling and session management",
  "tokenBudget": 50000
}
```

Response (202 Accepted):
```json
{
  "run": {
    "id": "run-abc123",
    "status": "pending",
    "teamId": "team-123",
    "task": "Audit the authentication module..."
  }
}
```

Poll for completion:
```http
GET /api/v1/agents/teams/runs/run-abc123
```

---

## How the Coordinator Works

1. The coordinator receives a prompt listing all team members with their roles and descriptions.
2. It responds with `{"assignTo": ["profileName1", ...], "reasoning": "..."}`.
3. The assigned profiles are validated against team members; invalid names fall back to the first member.
4. Delegations are dispatched in parallel when multiple members are assigned.
5. If multiple results are returned, a synthesis call combines them into a single response. On the TypeScript gateway the results of members that failed are left out; the run fails only when all of them failed.

---

## Workflow `triggerMode: 'any'`

A workflow step with `triggerMode: 'any'` runs only if at least one of its dependencies completed. It still waits until all of them are done, see [Workflows](workflows.md#or-trigger-dependencies-with-triggermode-any):

```json
{
  "id": "process",
  "type": "agent",
  "dependsOn": ["source-a", "source-b"],
  "triggerMode": "any",
  "config": { "profile": "analyst", "taskTemplate": "Process first available result" }
}
```

If **all** upstream deps fail or are skipped, the `any`-step is also skipped.

---

## Strict Output Schema Enforcement

On the TypeScript gateway, workflow steps can opt into strict schema enforcement via `outputSchemaMode: 'strict'` in their `config`. `sy-core` does not check schemas.

```json
{
  "id": "score",
  "type": "webhook",
  "name": "Get score",
  "config": {
    "url": "https://api.example.com/score",
    "outputSchema": { "type": "object", "required": ["status"] },
    "outputSchemaMode": "strict"
  }
}
```

The answer of an `agent` step is a text, so a schema of the type `object` never fits it.

In `strict` mode the step **fails** (rather than just logging a warning) when the output doesn't match the schema. This propagates through `onError` as normal — `onError: 'continue'` will still allow the workflow to proceed.

The default (`audit`) only writes a warning to the log and the audit log and continues.
