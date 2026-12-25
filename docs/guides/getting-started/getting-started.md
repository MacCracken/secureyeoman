# Getting Started Guide

> How to install, configure, and run SecureYeoman

## Prerequisites

- API key for at least one AI provider (Anthropic, OpenAI, Google Gemini, OpenCode Zen, or Ollama)
- PostgreSQL 16+ with the extension pgvector. The server does not start without a database. The Docker image brings its own
- For source installs: Node.js 24 LTS or later (26 is the default), npm, Git

---

## Installation

### Option 1: Single Binary (Recommended)

No Node.js or npm required, but a PostgreSQL database. The setup wizard asks for its address:

```bash
curl -fsSL https://secureyeoman.ai/install | bash
secureyeoman init
secureyeoman start
```

`secureyeoman init` writes `.env` and `secureyeoman.yaml` to the current directory, and `secureyeoman start` reads them there.

Or download directly from [GitHub Releases](https://github.com/MacCracken/secureyeoman/releases):

| Binary | Requires | Platform |
|--------|----------|----------|
| `secureyeoman-<version>-linux-x64` | PostgreSQL | Linux x64 |
| `secureyeoman-<version>-linux-arm64` | PostgreSQL | Linux arm64 |
| `secureyeoman-<version>-darwin-arm64` | PostgreSQL | macOS Apple Silicon |
| `secureyeoman-<version>-windows-x64.exe` | PostgreSQL | Windows x64 |

Releases up to 0.5.5 also have files with `-sqlite-` in their names. They need PostgreSQL as well: SecureYeoman has no storage in SQLite.

Each of them also needs `secureyeoman-<version>-migrations.tar.gz`, unpacked in the directory of the binary, and `secureyeoman-<version>-dashboard.tar.gz` there too if you want the dashboard. The installer does both for you.

```bash
# Verify the files you downloaded
sha256sum -c --ignore-missing SHA256SUMS

# Tell it where the database is, then start
export DATABASE_URL="postgresql://<user>:<password>@localhost:5432/<database>"
export SECUREYEOMAN_ADMIN_PASSWORD="<your admin password>"
secureyeoman start
```

Without `DATABASE_URL` the server uses `DATABASE_HOST`, `DATABASE_PORT`, `DATABASE_USER` and `DATABASE_NAME`, by default the database and user `secureyeoman` on `localhost:5432`, with the password in `POSTGRES_PASSWORD`.

The API and dashboard are both available at http://localhost:18789.

### Option 2: From Source

```bash
git clone https://github.com/MacCracken/secureyeoman.git
cd secureyeoman
npm install

# Create environment file
cp .env.dev.example .env.dev
# Edit .env.dev with your configuration

# Start the system (Docker Compose, profile dev)
npm run dev
```

The API and dashboard will be available at http://localhost:18789.

### Option 3: Docker

```bash
git clone https://github.com/MacCracken/secureyeoman.git
cd secureyeoman
cp .env.dev.example .env.dev
# Edit .env.dev with your configuration

# Core with embedded PostgreSQL, dashboard dev server and MCP service, built from source
docker compose --env-file .env.dev --profile dev up -d

# Or the production image, also built from source, with the MCP service
docker compose --env-file .env.dev --profile prod up -d --build
```

> **Important — `--env-file` flag:** Always pass `--env-file <your-env-file>` when running Docker Compose. The `docker-compose.yml` uses `${VAR:-}` substitution for some settings (database password, AGNOS, Agnostic, Photisnadi, etc.) in the `environment:` block. Without `--env-file`, Docker Compose can only resolve these from your shell environment — if they aren't exported there, they resolve to empty strings and **override** the values set in `env_file:`. The `--env-file` flag feeds your file into substitution as well, so shell takes priority and the file is the fallback.

Docker Compose services:

| Service | Port | Profile | Description |
|---------|------|---------|-------------|
| `sy-core` | 18789 | `dev`, `full-dev` | Core built from `Dockerfile.dev`: API, dashboard and embedded PostgreSQL |
| `secureyeoman` | 18789 | `prod` | The same, built from `Dockerfile` |
| `sy-mcp` | 3001 | `dev`, `prod`, `mcp`, `full`, `full-dev` | MCP protocol server (tools, resources, prompts) |
| `sy-dashboard-dev` | 3000 | `dev`, `full-dev` | Vite dev server for frontend development |
| `sy-pg` | 5432 (loopback) | `external-db` | PostgreSQL with pgvector, instead of the embedded one |
| `sy-agent` | 8099 | `agent`, `full`, `full-dev` | Standalone agent runtime with a database of its own |
| `sy-opa` | *(none)* | `opa`, `prod`, `full`, `full-dev` | Policy sidecar |

The core service serves the dashboard SPA at `/` and the REST API at `/api/v1/`. The MCP service signs in to core with `MCP_CORE_API_KEY`. Compose generates that key on first boot and shares it between the two containers, so there is nothing to set up.

> **Two servers.** The images that you build here contain `sy-core`, the Rust server. The released binaries and the published image `ghcr.io/maccracken/secureyeoman` contain the TypeScript gateway. Both use the same database, dashboard and port, but not everything works in both: `sy-core` answers `501` where something is missing, and the guides say what each server can do.

#### Production Docker image

```bash
docker build -t secureyeoman .
docker run --env-file .env.dev -p 18789:18789 \
  -v pgdata:/var/lib/postgresql/data -v sydata:/home/secureyeoman/.secureyeoman secureyeoman
```

The build compiles everything from source and needs no binary first. [Deployment](../../deployment.md) describes the published image, volumes and TLS.

---

## Configuration

### Required Environment Variables

Only the admin password is required:

```bash
SECUREYEOMAN_ADMIN_PASSWORD="<your admin password>"
```

These keys are optional. They must be at least 32 characters long. Generate your own -- do not reuse examples.

| Variable | Server | Purpose |
|----------|--------|---------|
| `SECUREYEOMAN_SIGNING_KEY` | both | HMAC-SHA256 signing for the audit chain |
| `SECUREYEOMAN_TOKEN_SECRET` | gateway | JWT token signing secret |
| `SECUREYEOMAN_ENCRYPTION_KEY` | gateway | AES-256-GCM encryption |
| `SECUREYEOMAN_JWT_SECRET` | `sy-core` | JWT token signing secret |

The gateway generates the ones that you leave out and stores them in its database, encrypted with the admin password. The Docker images with `sy-core` generate `SECUREYEOMAN_JWT_SECRET`. If you run `sy-core` without Docker, set it yourself: without it every restart signs all users out, and the server refuses to listen on anything but `127.0.0.1`.

### AI Provider Keys

The server starts without one, but chat needs at least one:

```bash
ANTHROPIC_API_KEY="sk-ant-..."
# or
OPENAI_API_KEY="sk-..."
# or
GOOGLE_GENERATIVE_AI_API_KEY="..."
# or
OPENCODE_API_KEY="..."
# or (for local Ollama -- no key needed, just the URL)
OLLAMA_HOST="http://localhost:11434"
```

### Optional Variables

```bash
SECUREYEOMAN_PORT=18789              # Gateway port (dashboard + API)
SECUREYEOMAN_HOST=127.0.0.1          # Gateway bind address
SECUREYEOMAN_LOG_LEVEL=info          # trace|debug|info|warn|error
```

### Configuration File

For advanced configuration of the gateway, create `secureyeoman.yaml` in the directory where you start it, or `~/.secureyeoman/config.yaml`:

```yaml
version: "1.0"
core:
  name: "F.R.I.D.A.Y."
  environment: development
  logLevel: info
  workspace: ~/.secureyeoman/workspace

security:
  rbac:
    enabled: true
    defaultRole: viewer
  encryption:
    enabled: true
    algorithm: aes-256-gcm
  sandbox:
    enabled: true
    technology: auto
  rateLimiting:
    enabled: true

model:
  provider: anthropic
  model: claude-sonnet-4-6
  maxTokens: 16384
  temperature: 0.7

soul:
  enabled: true
  learningMode: [user_authored]
  maxSkills: 50
  maxPromptTokens: 64000
```

See [Configuration Reference](../../configuration.md) for all available fields.

`sy-core` does not read this file. Its settings are environment variables and an optional `secureyeoman.toml` with `host`, `port`, `database_url`, `environment` and `cors`; see `secureyeoman.example.toml` in the repository.

### Vector Memory Setup (Optional)

Semantic search over memories and knowledge needs an embedding model. For `sy-core` see [Ollama Embeddings](../ai-and-llm/ollama-embeddings.md); the gateway also needs a vector store, see [`brain.vector`](../../configuration.md). Without it, both search by keywords.

---

## Quick Start

### 1. Start the System

```bash
# With the binary
secureyeoman start

# From a clone of the repository (Docker Compose, serves dashboard + API at :18789)
npm run dev

# Or start dashboard Vite dev server (hot-reload, requires core running)
npm run dev:dashboard

# Or start MCP service only (requires core running)
npm run dev:mcp
```

### 2. Access the Dashboard

Open your browser and navigate to:
- **Dashboard**: http://localhost:18789
- **API Health**: http://localhost:18789/health

> **Note:** `npm run dev:dashboard` starts a hot-reload Vite server on port 3000 for frontend development. For normal use, the dashboard is served by the core gateway at port 18789.

### 3. First Login

1. Open the dashboard at http://localhost:18789
2. Use the admin password you set in `SECUREYEOMAN_ADMIN_PASSWORD`
3. Open **Personality** to change your assistant. A new server starts with the personality FRIDAY, and with T.Ron, a security watchdog, as a second one

### 4. Send Your First Message

```bash
# Using the CLI (it needs a token, for example an API key from Administration > Secrets)
export SECUREYEOMAN_TOKEN="<your token>"
secureyeoman chat "Hello F.R.I.D.A.Y.!"

# Pipe input from stdin
cat README.md | secureyeoman chat "Summarize this:" -

# Using the API
curl -X POST http://localhost:18789/api/v1/chat \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <your-jwt-token>" \
  -d '{
    "message": "Hello F.R.I.D.A.Y.!"
  }'
```

### 5. Monitor in Real-Time

- The **Mission Control** page shows stat cards (active agents, heartbeat, tasks, cost, audit entries) and the status of core, database, audit chain and MCP. Its other tabs are **Costs**, **Full Metrics** and **Analytics**
- Tasks and heartbeats are under **Security > Automations**
- The audit log is under **Security > Reports & Logs**

---

## Verification

### Health Check

```bash
curl http://localhost:18789/health
```

Expected response:
```json
{
  "status": "ok",
  "version": "0.5.5",
  "uptime": 3600000,
  "networkMode": "local",
  "checks": { "database": true, "application": true, "auditChain": true }
}
```

`uptime` is in milliseconds. `sy-core` adds a few fields and has no `application` check.

### API Test

```bash
# Login and get a token
curl -X POST http://localhost:18789/api/v1/auth/login \
  -H "Content-Type: application/json" \
  -d '{"password": "your-admin-password"}'

# Fetch metrics with token
curl http://localhost:18789/api/v1/metrics \
  -H "Authorization: Bearer <accessToken>"
```

### WebSocket Connection

```javascript
// Test WebSocket connection in browser console
// The token goes into the subprotocol
const ws = new WebSocket('ws://localhost:18789/ws/metrics', ['token.<accessToken>']);
ws.onmessage = (event) => console.log(JSON.parse(event.data));
ws.onopen = () => {
  ws.send(JSON.stringify({
    type: 'subscribe',
    payload: { channels: ['metrics'] }
  }));
};
```

---

## Running Tests

```bash
npm test              # All tests across all packages
npm test -- --run     # Non-watch mode
npm test -- --coverage

# Security tests (need the PostgreSQL test database)
npx vitest run --project core:db tests/security
```

---

## MCP Service (Optional)

The MCP service (`@secureyeoman/mcp`) exposes SecureYeoman's capabilities as MCP tools, resources, and prompts for use with Claude Desktop and other MCP clients.

### 1. Configure Environment

The MCP service signs in to core with `MCP_CORE_API_KEY`, a key of at least 32 characters that you give to both. Docker Compose generates one on first boot and shares it, so there is nothing to set. Without Compose, generate a key once:

```bash
openssl rand -hex 32
```

and put the same value into the environment of core and of the MCP service:

```bash
# MCP Service
MCP_ENABLED=true
MCP_CORE_API_KEY=<the generated key>
```

All other MCP variables have sensible defaults. See [Configuration Reference](../../configuration.md) for the full list.

### 2. Start the MCP Service

**Local development:**

```bash
npm run dev:mcp
```

**Docker:**

```bash
# Adds the service to a core that already runs; the dev and prod profiles start both
docker compose --env-file .env.dev --profile mcp up -d
```

### 3. Verify

```bash
# Health check
curl http://localhost:3001/health

# Should return the status and version of the service
```

The MCP service auto-registers with core on startup. You'll see it in the dashboard under **Connections > MCP**.

### 4. Claude Desktop (stdio)

For Claude Desktop integration, add to your Claude Desktop config:

```json
{
  "mcpServers": {
    "secureyeoman": {
      "command": "node",
      "args": ["/path/to/secureyeoman/packages/mcp/dist/cli.js"],
      "env": {
        "MCP_TRANSPORT": "stdio",
        "MCP_CORE_URL": "http://127.0.0.1:18789",
        "MCP_CORE_API_KEY": "<the same key as core>"
      }
    }
  }
}
```

For full MCP configuration details, see the [Integration Setup Guide](../integrations/integrations.md#mcp-service-secureyeomanmcp).

---

## Security Toolkit (Optional)

The security toolkit exposes a curated set of Kali Linux tools as MCP tools (`sec_nmap`, `sec_gobuster`, `sec_ffuf`, `sec_sqlmap`, `sec_nikto`, `sec_nuclei`, `sec_whatweb`, `sec_wpscan`, `sec_hashcat`, `sec_john`, `sec_theharvester`, `sec_dig`, `sec_whois`, `sec_shodan`, and `sec_hydra`, which also needs `MCP_ALLOW_BRUTE_FORCE=true`) for use in authorized penetration testing, CTF challenges, and security research.

**Important:** The `ethical-whitehat-hacker` and `security-researcher` community skills work **independently** of the security toolkit. Skills are prompt instructions — they enhance agent reasoning regardless of whether the execution toolkit is installed. Install them from the marketplace whether or not you run the toolkit.

### Prerequisites

- Docker (for the recommended docker-exec mode)
- An MCP service that runs on the host, not the one of Docker Compose: it calls `docker exec`, and its container has no Docker client
- `MCP_EXPOSE_SECURITY_TOOLS=true` in the environment of the MCP service
- `MCP_ALLOWED_TARGETS` set to your authorized targets

### Setup

```bash
# Provision the Kali container and install all tools (~5 minutes first run)
secureyeoman security setup
```

This pulls `kalilinux/kali-rolling`, starts a persistent container named `kali-sy-toolkit`, and installs nmap, gobuster, ffuf, nikto, sqlmap, nuclei, whatweb, wpscan, hashcat, john, theHarvester, dig, and whois.

After setup, set these variables for the MCP service and restart it:

```env
MCP_EXPOSE_SECURITY_TOOLS=true
MCP_SECURITY_TOOLS_MODE=docker-exec
MCP_SECURITY_TOOLS_CONTAINER=kali-sy-toolkit
MCP_ALLOWED_TARGETS=10.10.10.0/24,ctf.example.com
# SHODAN_API_KEY=<optional — enables sec_shodan>
```

### Verify

```bash
secureyeoman security status
```

This shows the container state and which tools are available.

### Lifecycle

```bash
secureyeoman security teardown  # stop and remove the container
secureyeoman security update    # apt-get upgrade inside the container
```

### Community Skills

Install the security skills from the marketplace to get AI-guided methodology, ethical framing, and reasoning — regardless of whether the toolkit is running:

- **ethical-whitehat-hacker** — Authorized penetration testing methodology, scope awareness, responsible disclosure
- **security-researcher** — Security research mindset, CVE analysis, threat modeling

See the [Community Skills Registry](https://github.com/MacCracken/secureyeoman-community-repo) for the full catalogue.

For full security toolkit configuration, see the [Configuration Reference](../../configuration.md#security-toolkit).

---

## Agnostic QA Sub-Agent Team (Optional)

[Agnostic](https://github.com/MacCracken/agnostic) is a Python/CrewAI 6-agent QA platform that YEOMAN can spin up and orchestrate as a sub-agent team. Once running, YEOMAN agents can delegate full QA sessions — security audits, load tests, regression suites, compliance checks — via `agnostic_*` MCP tools.

### Prerequisites

- Docker and Docker Compose
- Agnostic cloned alongside this repo (or set `AGNOSTIC_PATH`)

```bash
git clone https://github.com/MacCracken/agnostic.git ../agnostic
```

### Start the Team

```bash
# Start all 6 agents + Redis + RabbitMQ + WebUI
secureyeoman agnostic start

# Check all containers are running
secureyeoman agnostic status
```

Then add to your `.env.dev`:

```env
MCP_EXPOSE_AGNOSTIC_TOOLS=true
AGNOSTIC_URL=http://127.0.0.1:8000
AGNOSTIC_API_KEY=<your-key>
# or, without a key:
# AGNOSTIC_EMAIL=<your-email>
# AGNOSTIC_PASSWORD=<your-password>
```

This `AGNOSTIC_URL` is for an MCP service that runs on the host. Inside the MCP container of Docker Compose, `127.0.0.1` is the container itself: give an address of the host that the container can reach.

### Available MCP Tools

These are the main ones:

| Tool | Purpose |
|------|---------|
| `agnostic_health` | Check Agnostic is reachable |
| `agnostic_agents_status` | Per-agent live status |
| `agnostic_dashboard` | Aggregate QA metrics |
| `agnostic_session_list` | Recent QA sessions |
| `agnostic_session_detail` | Full results for a session |
| `agnostic_generate_report` | Generate executive/security/performance report |
| `agnostic_submit_qa` | Submit a QA task to the full team |
| `agnostic_task_status` | Poll task completion |

### Lifecycle Management

```bash
secureyeoman agnostic stop              # stop the stack
secureyeoman agnostic pull              # pull latest images
secureyeoman agnostic logs              # tail all logs
secureyeoman agnostic logs senior-qa    # tail a specific agent
secureyeoman agnostic logs -f           # follow mode
secureyeoman agnostic --help            # full usage
```

The Agnostic UI is available at http://localhost:8000.

For configuration details see the [Configuration Reference](../../configuration.md#agnostic-qa-team-bridge) and [ADR 004 — Agents & Orchestration](../../adr/004-agents-and-orchestration.md).

---

## Next Steps

### Configure AI Providers

Set up multiple AI providers for redundancy:

```bash
# Add OpenAI
export OPENAI_API_KEY="sk-..."

# Add Gemini
export GOOGLE_GENERATIVE_AI_API_KEY="..."
```

### Set Up Integrations

Configure messaging platforms via the dashboard or API. On the gateway the assistant answers the senders that you name in **Allowed Senders** of the integration. See [Integration Setup Guide](../integrations/integrations.md).

### Customize Your Agent

Edit personalities on the **Personality** page of the dashboard. Skills are on the **Catalog** page.

### Explore the Dashboard

- **Mission Control**: Metrics and costs
- **Security**: Audit log, tasks and workflows, security settings
- **Personality**: Edit personalities
- **Catalog**: Install and edit skills
- **Connections**: Configure platform integrations and MCP
- **Chat**: Conversational AI interface with rich content rendering — assistant responses are displayed as full Markdown including syntax-highlighted code blocks (with language label and dark/light theme), interactive Mermaid diagrams (flowcharts, sequence diagrams, etc.), typeset math expressions via KaTeX (`$inline$` and `$$block$$`), GitHub-style alert callouts (`[!NOTE]`, `[!TIP]`, `[!WARNING]`, `[!CAUTION]`, `[!IMPORTANT]`), task list checkboxes, and styled tables
- **Editor** (when the security policy allows it): Monaco-based editor with an AI chat sidebar that also uses the same rich Markdown rendering for assistant responses

### Configure Extensions

The gateway can call webhooks of yours at certain points, for example before and after a sub-agent starts an external program:

```yaml
extensions:
  enabled: true
  allowWebhooks: true
```

Register the webhooks in the dashboard under **Developers** > **Extensions** or with `POST /api/v1/extensions/webhooks`. Code from an extension file is not run: the gateway only stores its manifest. `sy-core` stores webhooks, but does not call them.

See [Configuration Reference](../../configuration.md) for all extension options.

### Configure Code Execution

The gateway can run code (Python, Node.js, shell) that is sent to `POST /api/v1/execution/run`:

```yaml
execution:
  enabled: true
  approvalPolicy: first-time    # see below
  allowedRuntimes:
    - python
    - node
    - shell
  sessionTimeout: 1800000       # 30 minutes
  maxConcurrent: 5
```

> The code runs as an ordinary process with the rights of the server, not in a sandbox. Turn this on in trusted environments only.
>
> With the policies `first-time` (default) and `always`, the server answers with an approval request. Approve it, then send the code again, see [Approval Policies](../security/security-model.md#approval-policies).

`sy-core` does not run code and answers `501`.

### Configure A2A Protocol

The gateway can keep a list of other agent nodes, called peers. No SecureYeoman server carries out a task that a peer sends it, see [Agent Delegation & A2A](../enterprise/a2a-delegation.md).

```yaml
a2a:
  enabled: true
  trustedPeers:                 # addresses that a search for peers asks
    - http://192.168.1.20:8099
```

`POST /api/v1/a2a/discover` asks these addresses and adds the agent and edge nodes (`secureyeoman agent`, `secureyeoman edge`) that answer. You can also add a peer on the A2A tab of the Agents page. Peers start as untrusted and can be promoted to verified or trusted via the dashboard or API. There is no search of the local network: with `discoveryMethod: mdns` nothing is found.

`sy-core` stores peers, but answers `501` to a search and to a delegation.

---

## Troubleshooting

### Port Already in Use

```bash
lsof -i :18789
lsof -i :3000
# Kill the process or change ports via env vars
```

### Database Not Reachable

The server ends its start with an error when it cannot reach PostgreSQL. Check that the database runs and that `DATABASE_URL`, or `DATABASE_HOST` and `POSTGRES_PASSWORD`, are right. `sy-core` without any database settings does start, but answers `503` to everything that needs the database. The error `extension "vector" is not available` means that pgvector is not installed in PostgreSQL.

### AI Provider Connection Failed

Verify your API key is valid and you have network access to the provider's API endpoint.

### Debug Mode

```bash
SECUREYEOMAN_LOG_LEVEL=debug secureyeoman start
```

For more troubleshooting help, see the [Troubleshooting Guide](../../troubleshooting.md).

---

## Production Deployment

For production deployment considerations (systemd, Docker, reverse proxy, monitoring), see the [Deployment Guide](../../deployment.md). For Kubernetes deployments, see the [Kubernetes Deployment Guide](../deployment/kubernetes-deployment.md).

---

## Related Documentation

- [Configuration Reference](../../configuration.md)
- [API Reference](../../api/)
- [Security Model](../security/security-model.md)
- [Deployment Guide](../../deployment.md)
- [Kubernetes Deployment Guide](../deployment/kubernetes-deployment.md)
- [Troubleshooting Guide](../../troubleshooting.md)
