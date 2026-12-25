# Skills & Marketplace

The catalog (**Catalog** in the sidebar) holds skills, workflows, swarm templates, themes and personalities. They can be shared between instances as files. The exports of workflows and swarm templates have a `requires` field that names the integrations, tools or agent profiles they need.

| Type | Description | `requires` in the export |
|------|-------------|-------------------|
| **Skill** | Instructions injected into the prompt of a personality or a sub-agent | none; the tools are in the skill's own `mcpToolsAllowed` |
| **Workflow** | Multi-step automation pipeline | `{ integrations?, tools? }` |
| **Swarm template** | Multi-agent team configuration | `{ profileRoles }` |

They come from four places:

- **Builtin** -- Shipped with SecureYeoman, added at startup.
- **Community** -- Contributed to the [`secureyeoman-community-repo`](https://github.com/MacCracken/secureyeoman-community-repo) repository; synced in **Catalog → Community**.
- **User** -- Created by you on this instance.
- **Imported** -- Added from a shared JSON file.

---

## Skill Format

### Two Tables, One Schema Family

SecureYeoman uses two related skill schemas:

| Schema | Table | Purpose |
|--------|-------|---------|
| `CatalogSkillSchema` | `marketplace.skills` | Distribution -- browse, install, community sync |
| `SkillSchema` | `brain.skills` | Runtime -- active capability injected into the inference engine |

Both extend `BaseSkillSchema`, which owns the shared routing quality fields (`useWhen`, `doNotUseWhen`, `successCriteria`, `mcpToolsAllowed`, `routing`, `autonomyLevel`). They are copied when a skill is installed.

### Community Skill JSON

Community skills live in a Git repository under `skills/<category>/<name>.json`. Only `name` is required.

```json
{
  "name": "My Skill",
  "description": "What this skill does.",
  "version": "1.0.0",
  "author": "github-handle",
  "category": "productivity",
  "tags": ["useful", "fast"],
  "instructions": "You are a ...",
  "useWhen": "user asks to ...",
  "doNotUseWhen": "user wants to ...",
  "successCriteria": "Output includes X, Y, and Z.",
  "routing": "fuzzy",
  "autonomyLevel": "L1",
  "triggerPatterns": ["\\bkeyword\\b"],
  "mcpToolsAllowed": ["read_file", "web_search"]
}
```

**Fields that a sync ignores in community JSON** (they belong to installed skills):
`source`, `status`, `enabled`, `personalityId`, `actions`, `triggers`, `dependencies`, `provides`, `requireApproval`, `allowedPermissions`

### `author` Field

`author` can be a plain string or an object for richer attribution:

```json
"author": {
  "name": "Alice",
  "github": "alice",
  "website": "https://alice.dev",
  "license": "MIT"
}
```

When an object is provided, it is stored as `authorInfo`. The preview of the skill in the dashboard links to it.

### Autonomy Levels

All catalog skills carry an `autonomyLevel` (`L1`--`L5`) that is propagated to the brain skill on install. It is a label for the autonomy audit (see [AI Governance Guide](../security/ai-governance.md)); it does not restrict what the skill does.

| Level | Description |
|-------|-------------|
| L1 | Fully supervised -- every action requires explicit user approval |
| L2 | Supervised -- model acts but reports all steps |
| L3 | Semi-autonomous -- model acts independently on low-risk tasks |
| L4 | Autonomous -- model acts on most tasks, escalates only on high-risk decisions |
| L5 | Fully autonomous -- operates without human in the loop |

Community skill authors should default to `L1` unless the skill is intentionally designed for higher autonomy.

### Credential Hygiene

Never put literal credentials in skill instructions: they become part of the prompt and are sent to the AI provider. The gateway warns you when you save such a skill (`sy-core` does not):

```json
{ "skill": {...}, "warnings": ["Bearer token detected — use a $VAR_NAME reference instead"] }
```

A name like `$AUTH_TOKEN` in the instructions is only text. Neither server replaces it with a secret. Give the credentials to the tool or the integration that needs them instead.

### `{{output_dir}}` Template Variable

Use `{{output_dir}}` in your skill instructions to reference a standardized output location. It expands at runtime to:

```
outputs/{skill-slug}/{iso-date}/
```

Example:
```
Save your analysis to {{output_dir}}report.md
```

Becomes:
```
Save your analysis to outputs/code-reviewer/2026-02-24/report.md
```

The server does not create the directory; it only writes the path into the prompt.

### Full Skill Example

```json
{
  "name": "Code Reviewer",
  "description": "Reviews code for correctness, security, performance, and maintainability.",
  "useWhen": "user asks to review a PR, diff, file, or function",
  "doNotUseWhen": "writing new code from scratch, debugging a runtime error, or answering general programming questions",
  "successCriteria": "Review complete with: summary, critical issues, suggestions, and at least one positive observation.",
  "routing": "fuzzy",
  "mcpToolsAllowed": ["read_file", "list_directory"],
  "triggerPatterns": ["review.*code|code.*review", "\\bpr\\b|pull.?request", "\\bdiff\\b"],
  "instructions": "You are an expert code reviewer...\n\nSave findings to {{output_dir}}review.md"
}
```

---

## Skill Catalog

### Skill Origins

Every catalog skill has an `origin` field derived from its `source` at read time:

| `source` (DB) | `origin` (derived) | Meaning |
|---|---|---|
| `builtin` | `marketplace` | Shipped with SecureYeoman |
| `published` | `marketplace` | Published via the API of the gateway (`sy-core` stores `local`) |
| `community` | `community` | Synced from a community JSON repository |

Use `origin` (not `source`) when you need to distinguish marketplace vs community skills in code or API calls. `source` is a distribution sub-type; `origin` is the high-level discriminator.

### Installing a Skill

`POST /api/v1/marketplace/:id/install`, with `{ "personalityId": "..." }` for one personality or an empty object for all of them. On the command line: `secureyeoman skill install <id>`.

When a catalog skill is installed:

1. The catalog record is found by `id`
2. A new `brain.skills` row is created with the fields of `BaseSkillSchema` (including `mcpToolsAllowed`, `routing`, `autonomyLevel`)
3. Its `source` becomes `community` for community skills and `marketplace` for all others
4. `personalityId` scopes the brain skill to a specific personality (or `null` for global)
5. `marketplace.skills.installed` is set to `true`

If the personality already has the skill, or it is installed for all personalities, no second copy is made.

### Uninstalling a Skill

`POST /api/v1/marketplace/:id/uninstall`, or `secureyeoman skill uninstall <id>`

1. All matching brain skill records are removed (or only the personality-scoped one if `personalityId` is provided)
2. `marketplace.skills.installed` is reset to `false` only if no brain records remain for that skill name

Deleting an installed skill directly also resets the flag when the last copy is removed.

### Dashboard

Open **Catalog** in the sidebar.

| Tab | Shows |
|-----|-------|
| Personal | The skills of your personalities. **Add Skill** creates one, **Import** reads a `.skill.json` file, and each skill can be exported as such a file |
| Marketplace | Builtin and published items |
| Community | Items synced from the community repository. Only visible when **Administration → Security → Community Skills** is on |
| Installed | What is installed, grouped by where it came from: AI Created, User Created, Marketplace, Community |

In the tabs Marketplace, Community and Installed you choose between Skills, Workflows, Swarm Templates, Themes and Personalities. Workflows and swarm templates appear only when **Workflow Orchestration** and **Sub-Agent Delegation** are on in **Administration → Security**.

---

## Skill Routing

### `triggerPatterns`

Regex patterns matched against the user's message, without regard to case. If one of them matches, the full instructions of the skill are added to the prompt. A skill without patterns is added when the message contains a word of its name that is longer than 3 characters. All other skills are only listed with name, description, `useWhen` and `doNotUseWhen`.

```json
"triggerPatterns": ["review.*code|code.*review", "\\bpr\\b|pull.?request"]
```

Use for **hard syntactic signals** (specific keywords the user almost always uses).

### `useWhen`

A plain-language description of when this skill should activate. Injected into the skill catalog in the system prompt so the model understands context.

```json
"useWhen": "user asks to review a PR, diff, file, or function for correctness or security"
```

Best practices:
- Be specific about the *trigger object* (a PR, a diff, a file)
- Use "user asks to" rather than "when code is present"
- Max 500 chars

### `doNotUseWhen`

Anti-conditions. Prevents false positives from related-but-different requests.

```json
"doNotUseWhen": "writing new code from scratch, debugging a runtime error, or answering general programming questions"
```

Best practices:
- List the most common false-positive scenarios
- Mirror the language of `useWhen` (symmetric framing)
- Max 500 chars

### `useWhen` vs `triggerPatterns`

| | `triggerPatterns` | `useWhen` |
|---|---|---|
| Matching | Regex against user text | Semantic -- model interprets |
| Precision | High for known phrases | High for nuanced intent |
| Recall | Low for novel phrasings | High |
| Combine? | Yes -- use both | Yes -- they complement |

For most skills: use `triggerPatterns` for known keyword signals + `useWhen`/`doNotUseWhen` for semantic context.

### `routing` Mode

#### `fuzzy` (default)

The model uses judgment to decide whether to activate the skill. Good for most skills.

#### `explicit`

Appends a deterministic sentence to the catalog entry:

> "To perform [Skill Name] tasks, use the [Skill Name] skill."

Use for **SOPs, compliance workflows, and incident response** where the model must not deviate to its own judgment.

```json
"routing": "explicit"
```

### `successCriteria`

Injected after the skill's full instructions block. Tells the model when the skill is complete, preventing it from over-generating or stopping too early.

```json
"successCriteria": "A PR summary has been generated with: overall quality rating, list of critical issues, list of suggestions, and at least one positive observation."
```

Best practices:
- State concrete output requirements (not vague "user is satisfied")
- Max 300 chars
- Use checklist-style phrasing

### `mcpToolsAllowed`

When non-empty, the prompt tells the model to use only the listed MCP tools while this skill is active.

```json
"mcpToolsAllowed": ["read_file", "list_directory", "web_search"]
```

Use cases:
- Security-sensitive skills that should not have shell access
- Skills that should only read, not write
- Focused skills where other tools would be distracting

Note: this is an instruction to the model. The server does not enforce it.

---

## Sharing Workflows

### Exporting a Workflow

#### Via the Dashboard

1. Open **Catalog → Marketplace** (or **Community**) and select **Workflows**.
2. Click **Export** on the workflow.
3. The browser downloads `<name>.workflow.json`.

#### Via the API

```bash
curl http://localhost:18789/api/v1/workflows/<id>/export \
  -H "Authorization: Bearer $TOKEN" \
  | jq .
```

Response:

```json
{
  "exportedAt": 1709295600000,
  "requires": {
    "integrations": ["gmail"]
  },
  "workflow": {
    "id": "wf-abc",
    "name": "Daily Morning Brief",
    "steps": [...]
  }
}
```

The `requires` field is **inferred automatically**:
- `integrations` -- Keywords like `gmail`, `github`, `slack` found in step configs.
- `tools` -- MCP tool names found in `step.config.toolName` fields.

A list that is empty is left out.

### Importing a Workflow

#### Via the Dashboard

The dashboard cannot import a workflow file. The workflows that the catalog lists, builtin ones (gateway only) and those from a community sync, are already on your instance: open them in **Automation**. The **Install** button in the catalog does not add anything, because a workflow of that name already exists.

#### Via the API

The body has the exported file in the field `workflow`:

```bash
jq '{ workflow: . }' daily-morning-brief.workflow.json |
  curl -X POST http://localhost:18789/api/v1/workflows/import \
    -H "Authorization: Bearer $TOKEN" \
    -H "Content-Type: application/json" \
    -d @-
```

Response (201):

```json
{
  "definition": { "id": "wf-xyz", "name": "Daily Morning Brief", ... },
  "compatibility": {
    "compatible": false,
    "gaps": {
      "integrations": ["gmail"]
    }
  }
}
```

`gaps` repeats what the file requires. The server does not check whether the integration is connected or the tool exists, so `compatible` is only `true` when the file requires nothing. The workflow is created in any case, and is enabled. A workflow of the same name must not exist. Connect integrations in **Connections**.

### `requires` of a Workflow

| Field | Type | Description |
|-------|------|-------------|
| `integrations` | `string[]` | Integration keywords (`github`, `gmail`, `slack`, `discord`, `telegram`, `notion`, `jira`, `stripe`, `twitter`, `youtube`, `spotify`, `linear`, `airtable`, `figma`, `gitlab`, `azure`, `aws`) |
| `tools` | `string[]` | MCP tool names referenced in step configs |

---

## Sharing Swarm Templates

### Exporting a Swarm Template

#### Via the Dashboard

1. Open **Catalog → Marketplace** (or **Community**) and select **Swarm Templates**.
2. Click **Export** on the template. The browser downloads `<name>.swarm.json`.

#### Via the API

```bash
curl http://localhost:18789/api/v1/agents/swarms/templates/<id>/export \
  -H "Authorization: Bearer $TOKEN"
```

Response:

```json
{
  "exportedAt": 1709295600000,
  "requires": {
    "profileRoles": ["security-researcher", "ethical-whitehat-hacker", "technical-writer"]
  },
  "template": {
    "id": "tmpl-abc",
    "name": "Security Audit Team",
    "strategy": "sequential",
    "roles": [...]
  }
}
```

The `profileRoles` list is inferred from `roles[].profileName`. These are the sub-agent profile names that must exist on the importing instance.

### Importing a Swarm Template

#### Via the API

The body has the exported file in the field `template`:

```bash
jq '{ template: . }' security-audit-team.swarm.json |
  curl -X POST http://localhost:18789/api/v1/agents/swarms/templates/import \
    -H "Authorization: Bearer $TOKEN" \
    -H "Content-Type: application/json" \
    -d @-
```

Response (201):

```json
{
  "template": { "id": "tmpl-xyz", "name": "Security Audit Team", ... },
  "compatibility": {
    "compatible": false,
    "gaps": {
      "profileRoles": ["ethical-whitehat-hacker"]
    }
  }
}
```

On `sy-core`, `gaps` names the profiles that do not exist there. The gateway repeats all profiles of the file without checking them. Create missing profiles in **Agents → Swarm → Profiles** with **New Profile**.

As with workflows, the dashboard cannot import a file, and **Install** in the catalog fails because the template is already there.

### `requires` of a Swarm Template

| Field | Type | Description |
|-------|------|-------------|
| `profileRoles` | `string[]` | Sub-agent profile names (by `profileName`) needed for all roles |

### Skills on Sub-Agent Profiles

Skills can be attached directly to sub-agent profiles, not just soul personalities. The skills must be in the catalog; they do not have to be installed for a personality.

**Adding a skill to a profile via the dashboard** -- Open **Agents → Swarm → Profiles**, expand **Skills** on a profile and add one from the catalog.

**Adding a skill to a profile via the API**:

```bash
# List the skills of a profile
GET /api/v1/agents/profiles/<profileId>/skills

# Add a skill
POST /api/v1/agents/profiles/<profileId>/skills
{ "skillId": "<id of the catalog item>" }

# Remove a skill
DELETE /api/v1/agents/profiles/<profileId>/skills/<skillId>
```

**What the sub-agent gets:**

- On `sy-core`, the full instructions of all its skills are part of the sub-agent's system prompt, up to 64,000 characters, in every kind of delegation.
- On the gateway, only a list with names and descriptions is added, and only in sequential swarms:

```
[Available skills for this agent]
- **SQL Expert**: Database query specialist
- **Code Reviewer**: Static analysis and best practices
```

---

## Community Skills

### Community Repository Structure

A sync reads these directories of the repository:

```
skills/         -- skill JSON files (this directory must exist)
workflows/      -- workflow JSON files
swarms/         -- swarm template JSON files
councils/       -- council template JSON files
themes/         -- theme JSON files
personalities/  -- personality Markdown files
```

The gateway also reads `security-templates/`, and workflows and swarms that are a directory with a `metadata.json`.

### Contributing a Workflow

Create a JSON file in `workflows/`. Required fields: `name`, `steps`.

### Contributing a Swarm Template

Create a JSON file in `swarms/`. Required fields: `name`, `roles`. Each role must have `role` and `profileName` fields.

### Syncing the Community Repository

Click **Sync** in **Catalog → Community**, run `secureyeoman skill sync`, or call the API:

```bash
POST /api/v1/marketplace/community/sync
{ "repoUrl": "https://github.com/your-org/community-repo" }   # optional
```

Nothing is synced automatically at startup. `repoUrl` is only accepted when **Administration → Security → Community Skills** (`allowCommunityGitFetch`) is on.

| | `sy-core` | Gateway |
|---|---|---|
| Fetches the repository with git | At every sync | Only when **Community Skills** is on. Otherwise it reads the directory as it is |
| Which repository | `repoUrl`, then `communityGitUrl` of the security policy (both only when **Community Skills** is on), then `COMMUNITY_GIT_URL`, then the public repository | `repoUrl`, then `communityGitUrl` of the security policy, which `COMMUNITY_GIT_URL` sets, then the public repository |
| Directory | `COMMUNITY_REPO_PATH`, default `/usr/share/secureyeoman/community-repo` | `security.communityRepoPath` or `COMMUNITY_REPO_PATH`, default `./community-repo` |

What the sync does with the items:

- **New files** are added with `source='community'`. Workflows and swarm templates can be used at once; skills, themes and personalities have to be installed.
- **Existing items** with the same name are updated. A skill that is already installed keeps its old text until you uninstall it and install it again.
- **Removed files**: the item disappears from the catalog. Workflows are deleted too. Installed skills, swarm templates and council templates stay.

---

## Related

- [AI Governance Guide](../security/ai-governance.md) -- autonomy levels, emergency stop
- [Personalities](./personalities.md) -- format of community personalities and themes
- [Swarms Guide](./swarms.md)
- [Workflows Guide](./workflows.md)
- [Marketplace & Skills ADR](../../adr/011-marketplace-and-skills.md)
