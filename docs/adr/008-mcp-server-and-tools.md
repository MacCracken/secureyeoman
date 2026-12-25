# ADR 008: MCP Server & Tools

**Status**: Accepted

## Context

SecureYeoman exposes a comprehensive Model Context Protocol (MCP) server with 400+ tools, 9 resources, and 4 prompts. This ADR consolidates decisions governing the MCP service architecture, tool registration, transport layer, tool categories, and context optimization.

## Decisions

### 1. MCP Service Architecture

**Dedicated Package.** MCP is extracted into a dedicated `@secureyeoman/mcp` package as a peer of `core`, `dashboard`, and `shared` in the monorepo.

**Auth Delegation.** The MCP service requires a live SecureYeoman core instance. The operator gives both the same service key, `MCP_CORE_API_KEY` (at least 32 characters), which core accepts as an API key with `role: service`. An earlier version generated the key in core and handed it out on an unauthenticated endpoint restricted to private addresses; it was removed because behind a reverse proxy every client has a private address. All MCP→core requests use the `x-api-key` header. User-facing requests are authenticated by delegating JWT validation to `POST /api/v1/auth/verify` on the core gateway. The service role has scoped permissions: `auth:read`, `mcp:execute,read,write`, `brain:read,write`, `soul:read`, `internal:read`, `integrations:read,write`. On `sy-core` only the service key itself can read the routes under `/api/v1/internal`. It may also store and delete secrets whose names start with `GITHUB_SSH_`, the encrypted copies of the SSH keys it made; the role alone does not allow that. RBAC permissions enforced per-tool. Every tool call logged to the audit chain. All tool outputs pass through `secret-redactor` middleware.

**Filesystem Isolation.** Disabled by default (`MCP_EXPOSE_FILESYSTEM=false`). When enabled, paths validated against an explicit allowlist. Requires `system.admin` RBAC role.

**Auto-registration.** On startup, registers itself with core's `McpStorage`. On shutdown, de-registers. Dashboard MCP Servers page immediately reflects status.

### 2. Tool Registration & Manifest

Tools registered via `registerTool` + `wrapToolHandler`, which automatically applies rate limiting, input validation, audit logging, and secret redaction. At startup the service sends core every registered tool with its description and argument schema; that list is what the AI sees.

**Skills/MCP Tool Separation.** `/api/v1/mcp/tools` returns the tools of the registered MCP servers that are enabled, those of the YEOMAN service only as far as the operator has them switched on. SecureYeoman's own skills are managed through the Skills system, preventing leakage between the two roles.

**Two-Level Feature Gating.** The tools of the YEOMAN service have two gates: the operator's switches (`mcp.config` table) and those of the personality (`soul.personalities.body.mcpFeatures` JSONB). A tool is offered, and runs, only while both are on. Per-personality toggles greyed out when global is off. All flags of a personality default to `false`, and so do those of the operator, except `exposeWebScraping`, `exposeWebSearch` and `exposeVoiceTools`.

- One table, `packages/core/src/mcp/tool-switches.ts`, says which switches hold a tool. Chat, sub-agents, the list of discovered tools and the execution of a call all read it.
- `exposeWeb` is the master switch of every `web_*` tool. Scraping (`web_scrape_*`, `web_extract_structured`, `web_fetch_markdown`) and search (`web_search*`) need their own switch as well.
- NetBox also needs `allowNetBoxWrite` of the security policy.
- `kb_*`, `sec_*`, `agnos_*`, `agnostic_*` and `shruti_*` have no switch in the personality; the operator decides alone. Tools without any switch (brain, tasks, system, soul) are always there.
- The switches are checked again when a call arrives, because a model can name a tool that it was not offered. `McpClientManager.callTool()` refuses a tool that the operator has switched off, whoever calls it.
- A call whose arguments are not a JSON object does not run; the model is asked to send it again. The emergency stop of a personality (`body.resourcePolicy.emergencyStop`) stops its MCP tools as well as the creation tools.
- A skill brings no rights: a tool that it lists under the name of an MCP or creation tool is that tool, with its switches.
- The tools of another server need the personality to have selected that server (`body.selectedServers`, which holds ids; names from older versions still work). A server that is disabled offers nothing, also when it registers its tools again.
- A sub-agent works for the personality that starts it, directly or by a swarm or a workflow, and gets no tool that this personality does not have (`actingPersonality`). An agent that the operator starts is held by the operator's switches alone.
- The creation tools of a personality (`body.creationConfig`) follow the same rule with the security policy: `allowSubAgents`, `allowSwarms`, `allowA2A`, `allowWorkflows`, `allowExperiments`, `allowDynamicTools`.

**Pre-built Catalog.** "Featured MCP Servers" grid with one-click connect. Cards show name, description, transport type, and required env var count. Supports both `stdio` and `streamable-http` transports.

### 3. Transport

Three MCP transports: **Streamable HTTP** (primary, JSON-RPC over HTTP POST), **SSE** (browser clients), **stdio** (Claude Desktop, local CLI). Remote MCP access supported via zero-trust networking proxy with 30-minute session TTL.

**Per-Session Server Pattern (Streamable HTTP).** Following the MCP SDK reference implementation, each MCP `initialize` request creates its own `McpServer` + `StreamableHTTPServerTransport` pair via the `createSessionServer()` factory on `McpServiceServer`. The factory registers all tools, resources, and prompts on the fresh server instance, then returns the transport. Sessions are tracked by the `mcp-session-id` header (set by the SDK transport). Subsequent requests carrying the same session ID are routed to their existing transport; requests without a session ID that are not `initialize` requests are rejected. This pattern enables multiple concurrent MCP sessions without the "Already connected to a transport" error that occurs when a single `McpServer` instance is reused across connections. The `isInitializeRequest()` helper from the MCP SDK is used to detect session-creating requests.

**Internal Tool-Call Endpoint.** `POST /api/v1/internal/tool-call` provides direct tool invocation that bypasses the MCP protocol entirely. This endpoint is used for service-to-service calls (e.g., core invoking MCP tools internally) where the overhead of MCP session negotiation is unnecessary. It accepts `{ name, arguments }` in the request body and returns the tool result directly.

### 4. Tool Categories

**Web Tools (12).** Scraping (4), search (2), browser automation (6 via Playwright). SSRF protection blocks private IPs, cloud metadata, non-HTTP protocols. Rate limited (10 req/min default). Output capped at 500 KB.

**Connected Account Tools.** Gmail (7), Twitter/X (10), GitHub API (18+) with SSH key management. Mode enforcement on Gmail (suggest/draft/auto). OAuth auto-refresh on 401.

**Trading Tools (5).** REST API bridge to trading backend via native `fetch`.

**Device Control.** One-click `stdio` MCP prebuilt using `uvx mcp-device-server` (18+ tools for camera, printer, audio, screen).

**Diagnostic Tools.** Two channels: core self-diagnostics (prompt injection) and sub-agent reporting (3 MCP tools for status, query, ping).

**CI/CD Tools (21).** GitHub Actions (6), Jenkins (5), GitLab CI (5), Northflank (5). Webhook ingest with platform-specific HMAC verification. `ci_trigger` and `ci_wait` workflow step types.

**Security Toolkits.** Kali (15 pentest tools), Network (38 tools: discovery, scanning, SSH, NetBox, NVD/CVE, PCAP), Docker (14 tools).

**Financial Charting.** 8 chart types via server-side SVG engine with MCP tools.

**Health Monitoring.** 60-second periodic health checks for external MCP servers with auto-disable after configurable failure threshold.

**Credential Management.** AES-256-GCM encrypted storage. Key derived from `SECUREYEOMAN_TOKEN_SECRET` via SHA-256 + salt. Credentials injected into server spawn environment. API exposes keys only, never decrypted values.

### 5. Context Optimization

**Smart Schema Delivery.** `packages/core/src/ai/mcp-tool-selection.ts` chooses in three steps. First what is allowed, by the switches above. Then what matters: core tools and those of selected servers always, a group of optional tools when the recent conversation matches its keywords, and any tool that the message or the personality's prompt names. A compact catalog block lists all allowed tools so the AI knows what exists without full schemas. At last what fits.

**Provider Limits.** Providers refuse a request with too many tools: OpenAI, Groq and Gemini take 128, xAI 1,000, Anthropic and local servers any number; 128 also holds for those that publish no limit (`packages/core/src/ai/tool-limit.ts`). With a fallback model the lowest limit counts. What stays is, in this order: tools that the user names, those that the personality or the conversation names, those that the message is about, those chosen for the personality, and the core tools. Between equals the name decides, so the same input gives the same tools. The log says how many were left out and which.

**OpenAI.** From GPT-5.4 on, Chat Completions refuses tools unless the reasoning effort is `none`. Requests with tools for these models go to the Responses API (`packages/core/src/ai/providers/openai-responses.ts`), over HTTP or over the WebSocket, and the reasoning goes back with the results. The conversation is not stored (`store: false`).

**Sub-Agents.** A profile that lists its tools gets their schemas. One with an empty list or `*` gets the core tools and those that its task is about.

Configuration: `alwaysSendFullSchemas` (default `false`) bypasses the relevance step when `true`; the provider's limit still holds.

## Consequences

**Positive:**
- Clean separation between MCP service and core agent orchestration.
- Full MCP protocol compliance across all three transports.
- 60-90% token reduction on cold requests via smart schema delivery.
- Two-level feature gating provides granular per-personality tool access.
- Pre-built catalog eliminates discovery and configuration friction.

**Negative:**
- Service-to-service communication adds ~1-5ms latency per core API call.
- Smart schema delivery may miss relevant tools if keywords don't match; `alwaysSendFullSchemas` restores deterministic behavior.
