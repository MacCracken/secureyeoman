# MCP Tool Context Optimization

The gateway uses **Smart Schema Delivery** to reduce the number of tool tokens sent on each AI request. Instead of sending the JSON schemas of all enabled MCP tools with every message, it sends only the schemas that matter for the current conversation.

> This guide describes the chat of the gateway, which the released binaries and the published container image contain. The chat of `sy-core` does not offer tools to the model yet.

## How It Works

For each chat request, the gateway decides in three steps which tools it offers to the model.

### Step 1 — What Is Allowed

- A tool of SecureYeoman's own MCP service needs two switches: the operator's under **Connections > MCP** and the one of the personality. Some tools have only an operator's switch, and tools without a switch are always allowed. The table of the switches is in `packages/core/src/mcp/tool-switches.ts`.
- The tools of any other MCP server are allowed when the personality has selected that server.

### Step 2 — What Matters for the Request

From the allowed tools, the request gets the schemas of:

- **Core tools** — every tool that is in none of the groups below (brain, tasks, system, soul, audit …)
- **Tools of other MCP servers** that the personality has selected
- **Relevant groups** — when one of their words appears in the message, or in what the assistant said in the last 20 messages
- **Named tools** — when the name of the tool is in the message or in the prompt of the personality

| Group | Words that count (selection) |
|---|---|
| Git / GitHub CLI | git, commit, branch, merge, diff, checkout, pull request |
| GitHub API | github, repo, repository, fork, ssh key, issue, push, clone |
| Filesystem | file, directory, folder, path, read file, write file |
| Web Scraping | scrape, crawl, fetch url, extract, parse html, web page |
| Web Search | search, google, look up, find online |
| Browser | browser, chrome, screenshot, click, navigate |
| Gmail | email, gmail, inbox, compose, message, mail, attachment |
| Twitter | twitter, tweet, post, mention, timeline |
| Network | network, device, topology, ping, traceroute, vlan, bgp |
| Twingate | twingate, vpn, zero trust, remote access |
| Security | scan, nmap, sqlmap, nuclei, vulnerability, pentest |
| Ollama | ollama, model, pull model, local model, llm |

A word counts wherever it appears, also as a part of another word. The full lists are in `packages/core/src/ai/mcp-tool-selection.ts`.

Tool descriptions longer than 200 characters are cut.

### Step 3 — What Fits

Many providers refuse a request with too many tools:

| Provider | Most tools per request |
|---|---|
| Anthropic, Ollama, LM Studio, LocalAI | No limit |
| Grok | 1000 |
| All others | 128 |

If there are more tools than that, those that matter least are left out. The order is: tools named in the message, tools named earlier in the conversation or in the prompt of the personality, tools that the message is about, tools that were chosen for this personality (from its skills and the servers it has selected), core tools, all others. The log of the gateway then has the entry `Left <n> tools out of the request` with the names.

### MCP Tool Catalog

All allowed tools (step 1) are listed in a compact catalog at the end of the system prompt, with the first sentence of their description. So the model knows which tools exist, even if their schemas are not part of the request:

```
## Available MCP Tools
Full tool schemas are loaded on-demand based on conversation context. All listed tools are available to call.

**GitHub API (OAuth)** (18): `github_profile`: …, `github_list_repos`: …
**Gmail** (7): `gmail_profile`: …, `gmail_list_messages`: …
**Core (Brain, Tasks, System, Soul)** (15): `knowledge_search`: …, `task_create`: …
```

## Configuration

### Smart Schema Delivery (default: on)

Go to **Security > Scope** and find the **Smart Schema Delivery** toggle.

| Setting | Behavior |
|---|---|
| Smart Schema Delivery (default) | Only the schemas of step 2 |
| Full Schemas Every Request | The schemas of all allowed tools with every request, as far as the limit of the provider allows |

The same with the API: `PATCH /api/v1/mcp/config` with `{ "alwaysSendFullSchemas": true }`.

### When to disable Smart Schema Delivery

- **Conversations** that jump between unrelated tool groups.
- **Debugging**: if the AI unexpectedly fails to call a tool it should know about, try disabling to rule out schema selection as the cause.

It is often enough to write the name of the tool in the message.

## Telemetry

Each chat request with MCP tools records a `mcp_tools_selected` audit event (level `debug`) with:

- `tools_available_count` — tools that are allowed
- `tools_sent_count` — schemas actually sent
- `tools_left_out_count` — tools left out because of the limit of the provider
- `full_schemas` — `true` when Smart Schema Delivery is off
- `personalityId` — the personality

View these in **Security > Reports & Logs**.

## Git and GitHub Switches

There are two kinds of GitHub tools with a switch of their own:

- `github_pr_*`, `github_issue_*` and `github_repo_*` use the `gh` program. They belong to the switch `exposeGit`, like the `git_*` tools.
- All other `github_*` tools (`github_profile`, `github_list_repos`, `github_sync_fork` …) use the GitHub REST API with a connected account. They belong to the switch `exposeGithub`.
