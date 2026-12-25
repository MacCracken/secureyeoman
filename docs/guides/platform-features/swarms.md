# Agent Swarms

A swarm lets several sub-agents work on one task, one after another or at the same time. Each agent in the swarm handles a specific role. This guide covers creating swarm templates, running swarms, and understanding the built-in presets.

---

## Concepts

- **Template** — a named composition of roles, each mapped to an agent profile
- **Role** — a named slot in the template (e.g. `researcher`, `coder`, `reviewer`)
- **Profile** — an agent configuration (system prompt, skills, model) stored in `agents.profiles`
- **Strategy** — how the roles work together, see below
- **Run** — an active execution of a swarm template against a specific task
- **Member** — one agent instance within a run, assigned to a role

| Strategy | What happens |
|----------|--------------|
| `sequential` | The roles work in their order. Each one sees the results of those before it. The result of the last one is the result of the run |
| `parallel` | All roles work at the same time. The coordinator profile, if there is one, combines their results; otherwise the result is a list of all of them |
| `dynamic` | Only the coordinator profile works on the task (`researcher` if none is set); the roles are not used. On the gateway it can delegate parts of the task itself, on `sy-core` it cannot |

On `sy-core` each agent is one call to the AI gateway at `HOOSH_URL`. The agents have no tools there: they cannot read files, search the web or run commands. On the TypeScript gateway they can use the MCP tools that are switched on and that their profile allows.

Swarms need the switches **Sub-Agent Delegation** and, below it, **Agent Swarms** in **Administration → Security** (`allowSubAgents` and `allowSwarms` in the security policy).

---

## Built-in Templates

Five templates are pre-installed and cannot be edited or deleted.

### `research-and-code`

Three agents in sequence: Researcher → Coder → Reviewer.

| Role | Profile | What it does |
|------|---------|-------------|
| researcher | researcher | Gathers relevant information and context |
| coder | coder | Implements the solution based on research |
| reviewer | reviewer | Audits implementation for quality and correctness |

Best for: feature implementation, bug analysis, refactoring tasks.

### `analyze-and-summarize`

Three agents: Researcher → Analyst → Summarizer.

| Role | Profile | What it does |
|------|---------|-------------|
| researcher | researcher | Gathers raw data and sources |
| analyst | analyst | Interprets and analyzes the data |
| summarizer | summarizer | Produces a concise, clear summary |

Best for: research reports, document digestion, competitive analysis.

### `parallel-research`

Two researchers running in parallel, results merged.

| Role | Profile | What it does |
|------|---------|-------------|
| researcher-a | researcher | Research primary angle |
| researcher-b | researcher | Research secondary angle |
| coordinator | analyst | Merges both perspectives |

Best for: balanced analysis, "pros vs. cons", multi-source comparison.

### `code-review`

Two agents: Coder → Reviewer.

| Role | Profile | What it does |
|------|---------|-------------|
| coder | coder | Implements the requested code |
| reviewer | reviewer | Reviews for quality and correctness |

Best for: quick implementation + review cycles.

### `prompt-engineering-quartet`

Four agents that turn an idea into a prompt with acceptance criteria (see the dedicated [Prompt Engineering Quartet guide](prompt-engineering-quartet-swarm.md)).

---

## Creating a Custom Template

### Dashboard

1. Go to **Agents → Swarm → Swarms**
2. Click **New Template**
3. Fill in:
   - **Name** — a name that no other template has (e.g. `my-analysis-swarm`)
   - **Description** — what the swarm is for
   - **Strategy** — sequential, parallel or dynamic
   - **Roles** — add one or more roles, each with a role name and the name of an agent profile
   - **Coordinator Profile** — optional, for parallel and dynamic swarms
4. Click **Create Template**

Custom templates appear below the built-in presets. They can be edited or deleted; built-in templates cannot.

### API

```bash
curl -X POST https://your-instance/api/v1/agents/swarms/templates \
  -H "Authorization: Bearer <jwt>" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "security-audit",
    "description": "Assess code security then suggest fixes",
    "strategy": "sequential",
    "roles": [
      { "role": "auditor",  "profileName": "security-expert" },
      { "role": "remediation", "profileName": "coder" }
    ]
  }'
```

`coordinatorProfile` is optional. The profile `security-expert` in this example has to be created first, see [Agent Profiles](#agent-profiles).

---

## Editing a Custom Template

### Dashboard

Click the **pencil** icon on any non-builtin template card to open the edit form. All fields are pre-populated.

### API

```bash
curl -X PATCH https://your-instance/api/v1/agents/swarms/templates/<id> \
  -H "Authorization: Bearer <jwt>" \
  -H "Content-Type: application/json" \
  -d '{ "description": "Updated description" }'
```

Returns `403` if the template is built-in.

---

## Running a Swarm

### Dashboard

1. Click **Launch** on a template in **Agents → Swarm → Swarms**
2. Enter the task and, if needed, some context
3. Click **Launch** below the form
4. The run appears under **Run History**. Open it to see its members and results, or to cancel it with **Cancel run**

### API

```bash
# Start a run
curl -X POST https://your-instance/api/v1/agents/swarms \
  -H "Authorization: Bearer <jwt>" \
  -H "Content-Type: application/json" \
  -d '{
    "templateId": "<template-id>",
    "task": "Analyze the security of our auth flow and suggest improvements",
    "tokenBudget": 200000
  }'

# Check run status
curl -H "Authorization: Bearer <jwt>" \
  https://your-instance/api/v1/agents/swarms/<run-id>

# Cancel a running swarm
curl -X POST -H "Authorization: Bearer <jwt>" \
  https://your-instance/api/v1/agents/swarms/<run-id>/cancel
```

`sy-core` answers the first request at once and works in the background. The gateway answers when the swarm has finished, so give the request enough time. To cancel a run on the gateway you need its id from the list of runs. Cancelling also stops the agents that are working.

### In a Conversation (gateway only)

On the gateway a personality can start a swarm itself:

```
Ask: "Run the research-and-code swarm to implement a Redis cache layer"
→ The AI calls the tool create_swarm with template: "research-and-code"
```

The personality also has to be allowed to: in its editor under **Body - Endowments → Resources → Orchestration**, switch on **Sub-Agent Delegation** and, below it, **Agent Swarms**.

---

## API Reference

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/agents/swarms/templates` | List templates (supports `limit`, `offset`) |
| `POST` | `/api/v1/agents/swarms/templates` | Create custom template |
| `GET` | `/api/v1/agents/swarms/templates/:id` | Get template detail |
| `PATCH` | `/api/v1/agents/swarms/templates/:id` | Update custom template |
| `DELETE` | `/api/v1/agents/swarms/templates/:id` | Delete custom template with its runs (403 for builtins) |
| `GET` | `/api/v1/agents/swarms/templates/:id/export` | Export a template |
| `POST` | `/api/v1/agents/swarms/templates/import` | Import an exported template |
| `GET` | `/api/v1/agents/swarms` | List recent swarm runs |
| `POST` | `/api/v1/agents/swarms` | Start a new swarm run |
| `GET` | `/api/v1/agents/swarms/:id` | Get run status + member results |
| `POST` | `/api/v1/agents/swarms/:id/cancel` | Cancel a running swarm |

---

## Agent Profiles

Swarm roles are mapped to **agent profiles** — lightweight agent configs stored separately from full personalities. The built-in profiles are `researcher`, `coder`, `reviewer`, `analyst`, `summarizer`, `vision-analyst`, `intent-engineer`, `context-engineer`, `prompt-crafter` and `spec-engineer`. `sy-core` shows them as `Researcher`, `Vision Analyst` and so on; both forms work there. Upper and lower case do not matter on either server.

Manage profiles in **Agents → Swarm → Profiles**, or via API:

```bash
# List profiles
curl -H "Authorization: Bearer <jwt>" https://your-instance/api/v1/agents/profiles

# Create a custom profile
curl -X POST https://your-instance/api/v1/agents/profiles \
  -H "Authorization: Bearer <jwt>" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "security-expert",
    "description": "Expert in application security, OWASP, and threat modeling",
    "systemPrompt": "You are a security expert. Focus on identifying vulnerabilities...",
    "maxTokenBudget": 50000
  }'
```

Other fields: `allowedTools` (names of tools, `*` as a wildcard; empty allows all, only used by the gateway) and `defaultModel`. Skills are added to an existing profile, see [Skills on Sub-Agent Profiles](skills-marketplace.md#skills-on-sub-agent-profiles).

---

## Policy & Security

Swarms are gated by two security policy toggles:

| Policy | Effect |
|--------|--------|
| `allowSubAgents` | Master switch — must be `true` for any delegation or swarm |
| `allowSwarms` | Set to `false` to allow delegation but not swarms. The gateway only withholds the tool `create_swarm` from personalities then; a run through the API is still started |

Configure in **Administration → Security**, or via `PATCH /api/v1/security/policy`.

The `tokenBudget` of a run (500,000 unless given) is divided equally among its members, a coordinator included. The budget of a member's profile applies when it is lower than the share. On `sy-core` this limits the length of the answer, to 16,384 tokens at most. On the gateway it limits all tokens that the agent uses, but no agent gets less than 20,000.

---

## Troubleshooting

### Swarm run refused or failed

`sy-core` refuses a run with `403` unless both `allowSubAgents` and `allowSwarms` are on in the security policy. The `error` of a failed run names the member that failed; verify that the agent profiles exist and that a model answers: on `sy-core` the AI gateway at `HOOSH_URL` must be reachable.

On the gateway a sequential run fails as soon as one member fails. A parallel run fails only when all members failed; otherwise the result has the error message of a failed member in place of its work. Open the run to see which member it was: its result starts with `Error:`.

### Profile not found

The `profileName` in a template must be the name or the id of an existing agent profile. Upper and lower case do not matter. List available profiles at `GET /api/v1/agents/profiles`.

### Answers are cut off

Increase the `tokenBudget` of the run or the budget of the member's profile, or break the task into smaller subtasks.
