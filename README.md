# SECUREYEOMAN

[![Version](https://img.shields.io/badge/Version-0.5.5-blue.svg)](https://github.com/MacCracken/secureyeoman/releases/tag/0.5.5)
[![CI](https://github.com/MacCracken/secureyeoman/actions/workflows/ci.yml/badge.svg)](https://github.com/MacCracken/secureyeoman/actions/workflows/ci.yml)
[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](https://www.gnu.org/licenses/agpl-3.0)
[![Commercial License](https://img.shields.io/badge/License-Commercial-green.svg)](docs/guides/enterprise/licensing.md)
[![Security: Enterprise-Grade](https://img.shields.io/badge/Security-Enterprise--Grade-green.svg)]()
[![Tests: 24,000+](https://img.shields.io/badge/Tests-24%2C000%2B-brightgreen.svg)]()
[![TypeScript](https://img.shields.io/badge/TypeScript-6.0-blue.svg)](https://www.typescriptlang.org/)

> **Your AI. Your Rules. Your Infrastructure.**
>
> Most AI assistants serve their platform. SecureYeoman serves you — self-hosted, enterprise-hardened, and answerable only to you.
>
> Keep it local. Go hybrid. Connect any provider. Your data only moves when you say so.

Ships with the default Agent Personality **F.R.I.D.A.Y.** — **F**riendly, **R**eliable, **I**ntelligent, **D**igitally **A**daptable **Y**eoman.

---

## Quick Start

**Option A — Single binary (needs PostgreSQL 16+ with pgvector):**
```bash
curl -fsSL https://secureyeoman.ai/install | bash
secureyeoman init    # asks for the database address and the admin password
secureyeoman start
```

**Option B — Docker (pre-built image):**
```bash
docker run -d --name secureyeoman -p 18789:18789 \
  -v sy-pgdata:/var/lib/postgresql/data \
  -v sy-data:/home/secureyeoman/.secureyeoman \
  -e SECUREYEOMAN_HOST=0.0.0.0 \
  -e SECUREYEOMAN_ADMIN_PASSWORD="your-32-char-admin-password" \
  ghcr.io/maccracken/secureyeoman:latest
```
Images up to 0.5.5 serve the API only; the dashboard comes with later ones.

**Option C — Docker Compose (build from source):**
```bash
git clone https://github.com/MacCracken/secureyeoman.git
cd secureyeoman
cp .env.example .env.dev   # set the admin password and your AI provider key
docker compose --env-file .env.dev --profile prod up -d --build
```

**Option D — From source:**
```bash
git clone https://github.com/MacCracken/secureyeoman.git
cd secureyeoman
cp .env.dev.example .env.dev   # set the admin password and your AI provider key
docker compose --env-file .env.dev --profile external-db up -d   # PostgreSQL with pgvector
npm install && npm run build
set -a && . ./.env.dev && set +a
node packages/core/dist/cli.js start
```

**Option E — Edge/IoT binary (Rust `sy-edge`, ~8 MB):**
```bash
curl -fsSL https://secureyeoman.ai/install | bash -s -- --edge
# Keep this token: every call to the node's API needs it, and it does not start without one
export SECUREYEOMAN_EDGE_API_TOKEN="$(openssl rand -hex 32)"
echo "$SECUREYEOMAN_EDGE_API_TOKEN"
secureyeoman-edge start --parent http://your-server:18789
```

Then open http://localhost:18789 and complete the onboarding wizard.

See the [Getting Started Guide](docs/guides/getting-started/getting-started.md) for full setup, and the [Kubernetes Guide](docs/guides/deployment/kubernetes-deployment.md) for the Helm chart.

---

## What is SECUREYEOMAN?

A **sovereign AI agent platform** that runs on your infrastructure, with the AI providers that you choose. With local models only, no conversation leaves your premises.

- **Self-hosted, not SaaS** — single binary, Docker, or Kubernetes. Your data stays on your machines.
- **Governed by design** — RBAC, an audit trail with a cryptographic chain, content guardrails, and policies checked with OPA/CEL (gateway).
- **Multi-agent orchestration** — swarms, teams, councils, DAG workflows, and an MCP server with more than 450 tools.
- **Training tools** — dataset export, distillation, LoRA fine-tuning, LLM-as-Judge evaluation, preference data for DPO, conversation analytics.

---

## Key Capabilities

There are two servers. The **gateway** (TypeScript) is what the released binaries and the published image contain. **`sy-core`** (Rust) is its successor; it is what `Dockerfile` and `docker-compose.yml` build. `sy-core` does not have everything yet and answers `501` where something is missing.

| Area | Highlights |
|------|-----------|
| **Security** | Password, JWT and API key sign-in, OpenID Connect (through the API), RBAC, encrypted secrets (AES-256-GCM, gateway), mTLS (gateway), content guardrails, prompt security (gateway), DLP checks on request, secrets in Vault/OpenBao (gateway), WebAuthn (through the API), break-glass emergency access |
| **AI Models** | 13 providers (Anthropic, OpenAI, Gemini, Ollama, DeepSeek, Mistral, Grok + more), usage and cost figures, automatic fallback and local-first routing (gateway) |
| **Agents** | Personalities with memory and skills, sub-agent delegation, swarms (3 strategies, 5 built-in templates), teams, Council of AIs, sharing skills and personalities with other instances (gateway) |
| **Workflows** | DAG orchestration, visual builder, retries and fallbacks; human approval gates, most step types and 29 built-in templates on the gateway only |
| **Training** | Dataset export, distillation, LoRA fine-tuning, LLM-as-Judge evaluation, preference data for DPO, conversation analytics, A/B experiments. Jobs run on the gateway only |
| **Dashboard** | React + Vite + Tailwind, dark and light themes, mission control, collaborative editing of prompts and skills, conversation branching, code editor with canvas workspace, inline AI completion |
| **Integrations** | 31 platforms on the gateway (Slack, Discord, GitHub, Gmail, Teams, WhatsApp + more), 8 on `sy-core`; on the gateway the assistant [answers the senders that you allow](docs/guides/integrations/integrations.md#answers-to-incoming-messages). 5 code forges (Delta, GitHub, GitLab, Bitbucket, Gitea), JFrog Artifactory, 21 CI/CD tools, security toolkits (Kali, network, Docker) |
| **MCP** | About 350 tools with the default settings, more than 450 with every group switched on; 9 resources, 4 prompts; streamable HTTP and stdio transports |
| **Enterprise** | Supply chain security (SBOM, SLSA provenance, signed releases), Prometheus/Grafana, OpenTelemetry (gateway), audit export, risk register, access review campaigns, SCIM 2.0 provisioning (`sy-core`), backups and Statement of Applicability (gateway) |
| **Simulation** | Tick-driven engine (realtime/accelerated/turn-based), emotion & mood model (Russell's circumplex), spatial & proximity engine (3D zones, proximity triggers), experiment runner. Runs on the gateway only |
| **Knowledge** | Document ingestion (text, Markdown; with the gateway also PDF, HTML, URL, GitHub Wiki), full-text search, semantic search with an embedding model (the gateway also needs a vector store), memory ranking by use (ACT-R) |
| **Deployment** | Single binary and Docker image (the gateway), Docker images built from source (`sy-core`), Kubernetes Helm chart, Edge/IoT binary (Rust `sy-edge`, ~8 MB; Linux x64) |

See the [Feature Reference](docs/features.md) for the complete breakdown.

---

## Required Environment Variables

```bash
SECUREYEOMAN_ADMIN_PASSWORD="your-32-char-admin-password"

ANTHROPIC_API_KEY="sk-ant-..."   # or OPENAI_API_KEY, GOOGLE_GENERATIVE_AI_API_KEY, etc.
```

The server needs PostgreSQL as well: set `DATABASE_URL`, unless you run a Docker image, which brings its own database. The keys for signing and encryption are optional; the [Getting Started Guide](docs/guides/getting-started/getting-started.md#required-environment-variables) lists them.

See [.env.example](.env.example) and the [Configuration Reference](docs/configuration.md) for all options.

---

## Usage

**Dashboard** — http://localhost:18789 for chat, tasks, security events, personality editor, and settings.

**CLI (58 commands):** most of them need a token in `SECUREYEOMAN_TOKEN`.
```bash
secureyeoman start                              # start the server
secureyeoman health                             # check server health
secureyeoman status --profile                   # server status + memory profiling
secureyeoman model switch anthropic claude-sonnet-4-6
secureyeoman tui                                # full-screen terminal dashboard
secureyeoman workflow list                      # manage DAG workflows
secureyeoman dlp scan report.txt                # check a text against the DLP policies
secureyeoman audit reports --json               # memory audit reports
secureyeoman knowledge ingest-url https://...   # add a web page to the knowledge base (gateway)
secureyeoman guardrail filters                  # guardrail pipeline (gateway)
secureyeoman skill list                         # marketplace skills
secureyeoman help                               # all 58 commands
```

**MCP Integration** — Connect to any MCP-compatible client (Claude Desktop, etc.):

```json
{
  "mcpServers": {
    "secureyeoman": {
      "command": "node",
      "args": ["/path/to/secureyeoman/packages/mcp/dist/cli.js"],
      "env": {
        "MCP_TRANSPORT": "stdio",
        "MCP_CORE_URL": "http://127.0.0.1:18789",
        "MCP_CORE_API_KEY": "the same key as the core, at least 32 characters"
      }
    }
  }
}
```

Or connect via HTTP: `http://localhost:3001/mcp/v1`. The compose profiles `dev` and `prod` start the MCP service; `--profile mcp` adds it to a core that already runs.

> [!WARNING]
> **Never use OAuth tokens, session cookies, or credentials from Claude.ai, ChatGPT, or any other
> AI provider's consumer product.** Always use official API keys from developer consoles.

---

## Documentation

| | |
|---|---|
| **[Getting Started](docs/guides/getting-started/getting-started.md)** | Installation, configuration, first steps |
| **[CLI Reference](docs/guides/getting-started/cli-reference.md)** | All 58 commands with examples |
| **[Configuration Reference](docs/configuration.md)** | All YAML fields and environment variables |
| **[Feature Reference](docs/features.md)** | Complete feature breakdown |
| **[REST API](docs/api/rest-api.md)** | REST API reference |
| **[WebSocket API](docs/api/websocket-api.md)** | Real-time WebSocket protocol |
| **[OpenAPI Spec](docs/api/openapi.yaml)** | OpenAPI 3.1 specification |
| **[Deployment](docs/deployment.md)** | Binary, Docker, Kubernetes |
| **[Security Model](docs/guides/security/security-model.md)** | Threat model and security controls |
| **[White Paper](docs/white-paper.md)** | Architectural sovereignty & agentic governance |
| **[Architecture](docs/development/architecture.md)** | System architecture overview |
| **[ADRs](docs/adr/)** | 40 Architecture Decision Records |
| **[Roadmap](docs/development/roadmap.md)** | Development roadmap |
| **[Changelog](CHANGELOG.md)** | Release history |

**Guides** — See [`docs/guides/`](docs/guides/) for 72 topic guides including [CLI Reference](docs/guides/getting-started/cli-reference.md), [AI Providers](docs/guides/ai-and-llm/ai-providers.md), [Integrations](docs/guides/integrations/integrations.md), [Knowledge & Memory](docs/guides/ai-and-llm/knowledge-memory.md), [Workflows](docs/guides/platform-features/workflows.md), [Swarms](docs/guides/platform-features/swarms.md), [Single Sign-On](docs/guides/security/sso-saml.md), [DLP](docs/guides/security/data-loss-prevention.md), [Training](docs/guides/ai-and-llm/training-ml.md), [Multi-Region HA](docs/guides/enterprise/multi-region-ha.md), [Observability](docs/guides/enterprise/observability.md), [Security Testing](docs/guides/security/security-testing.md), and more.

---

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup, testing, code style, and contribution process.

---

## Getting Help

| Channel | Use it for |
|---------|------------|
| [GitHub Discussions](https://github.com/MacCracken/secureyeoman/discussions) | Questions, ideas, show-and-tell |
| [Troubleshooting Guide](docs/troubleshooting.md) | Common problems and fixes |
| [GitHub Issues](https://github.com/MacCracken/secureyeoman/issues) | Bug reports (include logs + OS/version) |
| security@secureyeoman.ai | Security vulnerabilities — **do not** open a public issue |

See [SECURITY.md](SECURITY.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

---

## Licensing

SecureYeoman uses a dual-license model:

- **AGPL-3.0** — for open-source use, self-hosting, and contributors. Anyone offering the software as a hosted service to third parties must publish their modifications.
- **Commercial license** — for enterprises that cannot accept AGPL terms, or for SaaS providers who need to keep modifications private.

Enterprise features (Adaptive Learning, SSO/SAML, Multi-Tenancy, CI/CD, Advanced Observability) require a commercial license key. See [`docs/guides/enterprise/licensing.md`](docs/guides/enterprise/licensing.md) for details.

---

<div align="center">

**SECUREYEOMAN** — Your AI. Your Rules. Your Infrastructure.

</div>
