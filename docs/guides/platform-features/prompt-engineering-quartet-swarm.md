# Prompt Engineering Quartet Swarm

The `prompt-engineering-quartet` is a builtin swarm template that runs four specialist agents in sequence to produce a fully engineered AI prompt with formal acceptance criteria and constraints.

## The Pipeline

```
Task ──► prompt-crafter ──► context-engineer ──► intent-engineer ──► spec-engineer ──► Deliverable
```

| Stage | Agent | Output |
|---|---|---|
| 1 | **Prompt Crafter** | Diagnosis of weaknesses + rewritten prompt with technique selection rationale |
| 2 | **Context Engineer** | Context window architecture — what to retrieve, compress, and include — with token budget breakdown |
| 3 | **Intent Engineer** | Clarified goal with resolved dimensions (audience, format, scope, constraints) and surfaced implicit sub-goals |
| 4 | **Spec Engineer** | Formal contract: self-contained problem statement, enumerated acceptance criteria, tiered constraints, decomposition map |

Each agent receives the output of all agents before it as additional context.

The outputs described here, and the example at the end, come from the detailed instructions that the profiles have on the TypeScript gateway. The profiles that `sy-core` creates in a new database (`Prompt Crafter`, `Context Engineer`, `Intent Engineer` and `Spec Engineer`) have only a short description as their prompt, so the answers there follow no fixed format. You can create profiles of your own with more detailed prompts.

## When to Use It

Use `prompt-engineering-quartet` when you need to:

- Turn a vague prompt idea into a production-ready, verifiable prompt
- Audit and harden an existing prompt end-to-end
- Produce a prompt that will be reused across many AI calls (the spec provides a quality benchmark)
- Train junior prompt engineers — the four-stage output is a complete worked example

Do **not** use it for:
- Simple one-off prompts where a single Prompt Craft invocation is sufficient
- Tasks where the intent is already crystal clear and fully specified

## Invoking the Swarm

### In a Conversation (gateway only)

Ask the personality for it. It calls the tool `create_swarm`:

```
create_swarm(
  template: "prompt-engineering-quartet",
  task: "Engineer a prompt for extracting structured JSON from legal contracts",
  context: "The AI will process PDFs from a legal firm. Output must be deterministic JSON. The model is GPT-4o.",
  tokenBudget: 200000
)
```

### Via the REST API

```bash
curl -X POST http://localhost:18789/api/v1/agents/swarms \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "templateId": "prompt-engineering-quartet",
    "task": "Engineer a prompt for extracting structured JSON from legal contracts",
    "context": "The AI will process PDFs from a legal firm. Output must be deterministic JSON. The model is GPT-4o.",
    "tokenBudget": 200000
  }'
```

### Via the Dashboard

1. Open **Agents → Swarm → Swarms**
2. Click **Launch** on **prompt-engineering-quartet**
3. Enter your task and optional context
4. Click **Launch** below the form

## Reading the Results

`GET /api/v1/agents/swarms/<run-id>` returns the run with four members — one per agent. Each member's `result` field contains that stage's full output:

```json
{
  "run": {
    "id": "...",
    "status": "completed",
    "result": "...(spec-engineer's final spec)...",
    "members": [
      { "role": "prompt-crafter", "result": "### Diagnosis\n..." },
      { "role": "context-engineer", "result": "### Context Audit\n..." },
      { "role": "intent-engineer", "result": "### Interpreted Goal\n..." },
      { "role": "spec-engineer", "result": "### Problem Statement\n..." }
    ]
  }
}
```

The top-level `result` is the spec-engineer's final output. Inspect individual members to trace the chain of reasoning.

## Token Budget Guidance

The `tokenBudget` of the run (500,000 unless given) is divided equally among the four agents. The budget of an agent's profile applies when it is lower than its share:

| Agent | Budget on the gateway | Budget on `sy-core` |
|---|---|---|
| prompt-crafter | 50,000 | 30,000 |
| context-engineer | 50,000 | 50,000 |
| intent-engineer | 40,000 | 20,000 |
| spec-engineer | 60,000 | 50,000 |

More than 240,000 tokens for the run therefore change nothing.

## Prerequisites

1. **Administration → Security**: switch on **Sub-Agent Delegation** and, below it, **Agent Swarms**.
2. To let a personality start the swarm itself (gateway only): in the personality editor under **Body - Endowments → Resources → Orchestration**, switch on **Sub-Agent Delegation** and **Agent Swarms**.

See the [Swarms guide](swarms.md) for more about runs and profiles.

## Agent Profiles

The four profiles have no filesystem, git, or web tool access. On the gateway they can look things up in the memory and the knowledge base; on `sy-core` they have no tools at all and work only with the task and the context you give them.

If your task requires researching the problem domain first, delegate that to the `researcher` profile (**Agents → Swarm → Delegate Task**) and give the result to the quartet as context.

## Example Output

**Task**: *"Engineer a prompt for a customer support triage agent that classifies inbound tickets by urgency and routes them to the correct team."*

---

**Prompt Crafter output** (excerpt):
> ### Diagnosis
> - **Weaknesses found**: No output format specified; urgency labels undefined; no examples of P1 vs P2 tickets
> - **Technique recommended**: Few-shot (3–5 labeled examples) + explicit JSON schema seeding
>
> ### Rewritten Prompt
> ```
> You are a support ticket triage agent. Classify the ticket and respond ONLY with valid JSON matching this schema:
> {"urgency": "P1"|"P2"|"P3"|"P4", "team": "Engineering"|"Billing"|"Product"|"General", "reason": string}
>
> Urgency levels:
> P1 — system down, data loss, security breach (respond in <1h)
> P2 — major feature broken, affecting multiple users (respond in <4h)
> P3 — minor issue, workaround available (respond in <24h)
> P4 — question or feedback (respond in <72h)
> ...
> ```

---

**Intent Engineer output** (excerpt):
> ### Interpreted Goal
> Design a classification + routing prompt for a support triage AI that reads inbound tickets and outputs: urgency level (P1/P2/P3/P4), team assignment (Engineering/Billing/Product/General), and a one-sentence reason.
>
> ### Resolved Dimensions
> | Dimension | Value | How Resolved |
> |-----------|-------|--------------|
> | Goal | Classify urgency + route to team | stated |
> | Audience | Support triage system (not human) | inferred from "agent" |
> | Format | Structured JSON output | inferred from machine-to-machine routing use case |
> | Scope | Inbound tickets only — no reply drafting | assumed, flagged |

---

**Spec Engineer output** (excerpt):
> ### Acceptance Criteria
> - [ ] AC1 — Output is valid JSON parseable without error
> - [ ] AC2 — `urgency` field is exactly one of: P1, P2, P3, P4
> - [ ] AC3 — `team` field is exactly one of: Engineering, Billing, Product, General
> - [ ] AC4 — `reason` is ≤ 25 words
> - [ ] AC5 — P1 tickets are never classified as P3 or P4 (regression test required)
> - [ ] AC6 — Response contains no additional text outside the JSON object
