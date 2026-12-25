# AI Providers & Models

This guide covers provider setup, API key management, provider accounts, local model quantization, and reasoning/cost controls.

> **Two servers.** The TypeScript gateway is what the released binaries and the published container image contain. `sy-core` is the Rust server that `Dockerfile` and `docker-compose.yml` in this repository build. Where they differ, this guide says so.

---

## Provider Setup & API Keys

### The Rule

| Method | Status | Notes |
|--------|--------|-------|
| **API key** (`sk-...`, `AIza...`) | **Required** | The only compliant way to use AI provider APIs in third-party applications |
| OAuth token from Claude.ai / Claude Code | **Banned** | Violates Anthropic ToS; triggers account suspension |
| Browser session cookie / localStorage token | **Banned** | Violates all major providers' ToS |
| Reverse-engineered endpoints | **Banned** | Violates ToS and potentially computer fraud laws |

> **Short answer**: Connect SecureYeoman to AI providers using API keys only. Never use OAuth tokens,
> session cookies, or browser-sourced credentials. Violating provider Terms of Service can result in
> account suspension, bans, or permanent loss of access.

### Why API Keys Are the Right Choice

- **Compliance** -- API keys are the authentication mechanism providers intend for third-party applications. Using them is the only way to stay within Terms of Service across all major providers.
- **Billing transparency** -- API key usage is billed at published API rates. OAuth tokens from consumer plans blur this accountability and can result in unexpected suspensions.
- **Granular control** -- API keys can be scoped, rotated, and revoked without affecting your main account.
- **Rate limits designed for automation** -- Consumer OAuth sessions have limits intended for a single human user; automation will exhaust them quickly and may trigger abuse detection.
- **Stable, documented endpoints** -- Provider REST APIs are versioned and stable. Internal endpoints used by consumer products are undocumented and can change without notice.

### Environment Variables

```bash
# .env -- use your API keys, not OAuth tokens

# Anthropic -- get from console.anthropic.com
ANTHROPIC_API_KEY=sk-ant-api03-...

# OpenAI -- get from platform.openai.com/api-keys
OPENAI_API_KEY=sk-...

# Google Gemini -- get from aistudio.google.com/app/apikey
GOOGLE_GENERATIVE_AI_API_KEY=AIzaSy...

# x.ai Grok -- get from console.x.ai
XAI_API_KEY=xai-...

# OpenCode Zen (BYOK model -- API key from opencode.ai/settings)
OPENCODE_API_KEY=...
```

### Getting Your API Keys

#### Anthropic (Claude)

1. Go to [console.anthropic.com](https://console.anthropic.com)
2. Create an account or sign in
3. Navigate to **API Keys**
4. Click **Create Key**
5. Copy the `sk-ant-api03-...` key -- it is only shown once

Cost: Usage-based billing starting at $0. Free tier has limited credits.

#### OpenAI

1. Go to [platform.openai.com/api-keys](https://platform.openai.com/api-keys)
2. Click **Create new secret key**
3. Copy the `sk-...` key

Cost: Usage-based. Add billing at [platform.openai.com/settings/billing](https://platform.openai.com/settings/billing).

#### Google (Gemini)

1. Go to [aistudio.google.com/app/apikey](https://aistudio.google.com/app/apikey)
2. Click **Create API key**
3. Copy the `AIzaSy...` key

Cost: Gemini Flash has a generous free tier; Pro requires billing.

#### x.ai (Grok)

1. Go to [console.x.ai](https://console.x.ai)
2. Sign in with your X/Twitter account
3. Navigate to **API Keys**
4. Click **Create API Key**
5. Copy the key -- it is only shown once

The gateway reads the list of models from x.ai with your key.
Cost: Usage-based. See [docs.x.ai/docs/models](https://docs.x.ai/docs/models) for current pricing.

#### Letta (Stateful Agent Platform)

Letta provides AI agents with persistent memory that survives context window limits. Unlike other providers, Letta agents remember information across conversations and self-improve over time.

1. Go to [app.letta.com](https://app.letta.com)
2. Create an account or sign in
3. Navigate to **Settings > API Keys**
4. Click **Create API Key**
5. Copy the key -- it is only shown once

```bash
LETTA_API_KEY=sk-letta-...
# Optional: reuse an existing agent instead of creating a new one
# LETTA_AGENT_ID=agent-<uuid>
# Optional: self-hosted Letta server
# LETTA_BASE_URL=http://my-letta-server:8283
# Optional: local Docker container shorthand
# LETTA_LOCAL=true
```

Available models (Letta `provider/model-id` format):
- `openai/gpt-4o` -- GPT-4o via Letta (requires OpenAI key in Letta settings)
- `openai/gpt-4o-mini` -- Fast, cost-effective
- `anthropic/claude-sonnet-4-6` -- Claude Sonnet via Letta
- `anthropic/claude-haiku-4-5-20251001` -- Fast Claude via Letta

Cost: Letta charges for the underlying model's tokens plus any Letta platform fee.
See [letta.com/pricing](https://letta.com/pricing) for current rates.

> **Note**: The Letta provider creates an agent of its own at the first request. Set
> `LETTA_AGENT_ID` to reuse a pre-existing agent and preserve memory across restarts.
> `sy-core` does not support Letta.

#### Local Models (Ollama, LM Studio, LocalAI)

No key needed. Name the address in `.env`; without it the provider is not offered in the list of models:

```bash
OLLAMA_HOST=http://localhost:11434
LMSTUDIO_BASE_URL=http://localhost:1234/v1
LOCALAI_BASE_URL=http://localhost:8080/v1
```

The gateway uses these variables to list the models. Its chat requests go to `model.baseUrl` of the configuration file, or to the addresses above when it is not set. `sy-core` uses the variables for both, and reads `OLLAMA_URL` as well.

Local models are the most private option -- no data leaves your machine.

### Supported Providers

| Provider | Env Variable | Type |
|----------|-------------|------|
| Anthropic | `ANTHROPIC_API_KEY` | Cloud |
| OpenAI | `OPENAI_API_KEY` | Cloud |
| Gemini | `GOOGLE_GENERATIVE_AI_API_KEY` | Cloud (gateway only) |
| DeepSeek | `DEEPSEEK_API_KEY` | Cloud |
| Mistral | `MISTRAL_API_KEY` | Cloud |
| Grok (xAI) | `XAI_API_KEY` | Cloud |
| Groq | `GROQ_API_KEY` | Cloud |
| OpenRouter | `OPENROUTER_API_KEY` | Cloud |
| Ollama | `OLLAMA_HOST` (address) | Local |
| LM Studio | `LMSTUDIO_BASE_URL` (address) | Local |
| LocalAI | `LOCALAI_BASE_URL` (address) | Local |
| Letta | `LETTA_API_KEY` | Cloud/Local (gateway only) |
| OpenCode Zen | `OPENCODE_API_KEY` | Cloud |
| hoosh (AGNOS gateway) | `HOOSH_URL` or `AGNOS_GATEWAY_URL`, `AGNOS_GATEWAY_API_KEY` in `sy-core`; `model.provider: hoosh` with `model.baseUrl` in the gateway | Local |

Keys can also be entered in the dashboard under **Administration > Secrets**. For Gemini, choose **Custom** there and name the key `GOOGLE_GENERATIVE_AI_API_KEY`; the entry "Google / Gemini" stores it under a name that the server does not read.

### Anthropic OAuth Token Enforcement

Anthropic's Terms of Service explicitly prohibit using OAuth tokens or session credentials obtained from Claude.ai or Claude Code in third-party applications. Server-side enforcement blocks OAuth tokens issued to Free, Pro, and Max plan accounts from being used outside of Claude Code and Claude.ai. Accounts that bypass this restriction face suspension.

If you see this error:

```
AuthenticationError: Your OAuth token cannot be used with third-party applications.
Use an API key from console.anthropic.com instead.
```

1. Stop using that token immediately -- continued use risks account suspension
2. Generate an API key at [console.anthropic.com/api-keys](https://console.anthropic.com/api-keys)
3. Update your `.env`: `ANTHROPIC_API_KEY=sk-ant-api03-...`
4. Restart SecureYeoman

### Key Validation

The gateway validates the key of a [provider account](#provider-accounts) against the API of the provider:

| Provider | Validation Method |
|----------|------------------|
| Anthropic | `GET /v1/models` with `x-api-key` header |
| OpenAI | `GET /v1/models` with `Bearer` token |
| Groq | `GET /v1/models` with `Bearer` token |
| OpenRouter | `GET /v1/models` with `Bearer` + referer headers |
| DeepSeek, Mistral, Grok, OpenCode, Letta | The provider's list of models with `Bearer` token |
| Gemini | `GET /v1beta/models?key=` query param |
| Ollama | `GET /api/tags` health check |
| LM Studio, LocalAI | `GET /v1/models` health check |

The model IDs that come back are stored with the account.

---

## Provider Accounts

The gateway can store several API keys per AI provider as named accounts, validate them and rotate them.

A request to a provider goes out with the key of one of its accounts:

1. The account that the personality names in `defaultModel.accountId`, for chats with this personality
2. The default account of the provider
3. The only account, if there is just one
4. The key in the environment variable of the provider, or in the secret of the same name (**Administration > Secrets**)

Disabled accounts are left out. A new key, another default or a changed account counts from the next request on. The costs of each request are recorded for its account.

At start the gateway makes a default account, `<provider> (imported from env)`, for every provider that has a key in the environment and no account yet. It holds no copy: it uses whatever key the environment has. The `baseUrl` of an account replaces the address of the provider; Anthropic and Gemini do not use it.

`sy-core` has no store for the keys: `add`, `validate` and `rotate` answer `501` there. Listing, changing, deleting and setting the default work.

### Adding Accounts

The dashboard has no page for provider accounts.

#### Via CLI

```bash
# Add an account; the key is asked for
secureyeoman provider add anthropic --label "Production Key" --default

# List all accounts
secureyeoman provider list

# Validate an account
secureyeoman provider validate <id>

# Set default
secureyeoman provider set-default <id>

# Rotate a key; the new key is asked for
secureyeoman provider rotate <id>

# View costs
secureyeoman provider costs
secureyeoman provider costs --json
```

A key given with `--key` can be read by other users of the machine in the process list.

#### Via API

```bash
# Create account
curl -X POST http://localhost:18789/api/v1/provider-accounts \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"provider":"anthropic","label":"Team Alpha","apiKey":"sk-ant-xxx"}'

# List accounts
curl http://localhost:18789/api/v1/provider-accounts \
  -H "Authorization: Bearer $TOKEN"

# Validate
curl -X POST http://localhost:18789/api/v1/provider-accounts/<id>/validate \
  -H "Authorization: Bearer $TOKEN"

# Cost summary
curl "http://localhost:18789/api/v1/provider-accounts/costs?from=1709251200000" \
  -H "Authorization: Bearer $TOKEN"

# Export CSV (gateway only)
curl "http://localhost:18789/api/v1/provider-accounts/costs/export" \
  -H "Authorization: Bearer $TOKEN" -o costs.csv
```

### Auto-Import from Environment

On startup, the gateway looks for the environment variables of the providers and creates a default account for each provider that has a key set but no account.

### Permissions

| Endpoint | Permission |
|----------|-----------|
| List, get, costs, trend, export | `ai:read` |
| Create, update, delete, validate, set-default, rotate | `ai:write` |

---

## Model Quantization

Quantization reduces the memory footprint of large language models by compressing weight precision from 32-bit floats down to 4-8 bits. This section helps you choose the right quantization level for your hardware when using Ollama.

### Hardware Tiers

| RAM Available | Recommended Quant | Notes |
|---|---|---|
| < 8 GB | `Q2_K` | Minimum quality -- last resort |
| 8-16 GB | `Q4_K_M` | Best balance (default recommendation) |
| 16-32 GB | `Q5_K_S` or `Q5_K_M` | Higher quality, still fast |
| 32+ GB | `Q8_0` | Near-lossless, best for production |

### Quantization Levels

| Level | Bits | Quality | Speed | Typical VRAM |
|---|---|---|---|---|
| `Q2_K` | ~2.5b | Low | Fastest | ~2-3 GB / 7B model |
| `Q3_K_M` | ~3.3b | Moderate | Fast | ~3-4 GB / 7B model |
| `Q4_K_M` | ~4.8b | Good (recommended) | Balanced | ~4-5 GB / 7B model |
| `Q5_K_S` | ~5.5b | Very good | Moderate | ~5-6 GB / 7B model |
| `Q5_K_M` | ~5.7b | Very good | Moderate | ~5-6 GB / 7B model |
| `Q8_0` | 8b | Best | Slowest | ~8-9 GB / 7B model |

### Model Family VRAM Estimates

| Model | Size | Q4_K_M | Q5_K_M | Q8_0 |
|---|---|---|---|---|
| Llama 3 8B | 8B | ~4.9 GB | ~5.7 GB | ~8.5 GB |
| Llama 3 70B | 70B | ~39 GB | ~46 GB | ~74 GB |
| Mistral 7B v0.3 | 7B | ~4.4 GB | ~5.1 GB | ~7.7 GB |
| Phi-3.5 Mini | 3.8B | ~2.4 GB | ~2.8 GB | ~4.2 GB |
| Phi-3 Medium | 14B | ~8.9 GB | ~10.4 GB | ~15.6 GB |
| Gemma 2 9B | 9B | ~5.5 GB | ~6.4 GB | ~9.6 GB |
| Gemma 2 27B | 27B | ~16.6 GB | ~19.3 GB | ~29 GB |
| DeepSeek-R1 Distill 7B | 7B | ~4.4 GB | ~5.1 GB | ~7.7 GB |
| DeepSeek-R1 Distill 14B | 14B | ~8.9 GB | ~10.4 GB | ~15.6 GB |

> **Note**: These are rough estimates. Actual usage varies by context window size, prompt length, and system overhead (typically +1-2 GB for OS/framework).

### Choosing a Quantization in Ollama

Ollama model names include the quantization tag after a colon:

```bash
# Pull a specific quantization
ollama pull llama3:8b-instruct-q4_K_M
ollama pull mistral:7b-instruct-q5_K_M
ollama pull phi3:3.8b-mini-instruct-q4_K_M

# Check available tags on the Ollama library
# https://ollama.com/library/llama3/tags
```

To set a quantized model as the active model:

```bash
# Via CLI
secureyeoman model switch ollama llama3:8b-instruct-q4_K_M

# Via API
curl -X POST http://localhost:18789/api/v1/model/switch \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"provider":"ollama","model":"llama3:8b-instruct-q4_K_M"}'
```

On the gateway, the switch lasts until the server restarts; `secureyeoman model default set ollama llama3:8b-instruct-q4_K_M` keeps the choice. With `sy-core`, the switch also survives a restart.

### Memory Warning

The gateway checks at startup whether the configured Ollama model fits in available RAM. If the model file exceeds 80% of system RAM, a warning is logged:

```
Ollama model "llama3:70b" (39.6 GB) may exceed available RAM (16.0 GB). Consider a lower quantization (e.g. Q4_K_M).
```

The same warning is included in `GET /api/v1/ai/health` as a `memoryWarning` field when applicable. `sy-core` does not make this check.

### Local-First Routing

If a cloud model is the primary one and a local model (Ollama, LM Studio or LocalAI) is among its fallbacks, enable **local-first mode** in the gateway to try the local model before making cloud API calls:

```bash
curl -X PATCH http://localhost:18789/api/v1/model/config \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"localFirst":true}'
```

The gateway goes on to the cloud primary if the local model is unreachable. The dashboard has no switch for this. `sy-core` stores the setting but does not use it yet.

### Quantization Tips

- **Start with Q4_K_M** unless you have a specific quality requirement -- it offers the best balance across most use cases.
- **Upgrade to Q5_K_M** if you need better reasoning quality and have spare RAM.
- **Use Q8_0** only for production deployments with dedicated GPU/RAM resources.
- **Avoid Q2_K** for production -- it noticeably degrades reasoning and instruction following.
- For coding tasks, higher quantization (Q5+ or Q8) produces measurably better code completion.

---

## Reasoning & Cost Controls

These settings are applied by the gateway. `sy-core` keeps them with the personality, but its chat does not use them yet.

### Reasoning Effort (OpenAI)

OpenAI's reasoning models support a `reasoning_effort` parameter that controls how much compute the model uses for chain-of-thought reasoning.

In the personality editor, open **Brain - Intellect > Reasoning Effort**:

1. **Enable** the reasoning effort toggle
2. **Select effort level**: Low, Medium, or High
   - **Low**: Faster, cheaper, suitable for simple tasks
   - **Medium**: Balanced reasoning depth
   - **High**: Maximum reasoning, best for complex analysis

Reasoning effort only applies to OpenAI models whose name starts with `o` and a digit (such as `o3`) or with `gpt-5` to `gpt-9`. For other models, the setting is ignored. Anthropic models have the settings **Analytical Depth** and **Extended Thinking** in the same section.

### Cost Estimate

The gateway chooses a model for a task and estimates what it costs:

```json
POST /api/v1/model/estimate-cost
{
  "task": "analyze security report",
  "context": "quarterly review"
}
```

`task` is required. `context`, `tokenBudget` (default 50000), `roleCount` (default 1) and `allowedModels` are optional. The answer names `selectedModel`, `tier` and `estimatedCostUsd`. `sy-core` does not have this route.

### Provider Health Tracking

The gateway tracks each provider's reliability via a rolling window of the last 100 requests.

| Status | Error Rate |
|--------|-----------|
| `healthy` | < 5% |
| `degraded` | 5-20% |
| `unhealthy` | >= 20% |

```
GET /api/v1/model/health
```

Returns per-provider health metrics:

```json
{
  "openai": {
    "errorRate": 0.02,
    "p95LatencyMs": 450,
    "status": "healthy",
    "consecutiveFailures": 0,
    "totalRequests": 100
  }
}
```

`sy-core` answers the same route with the state of Ollama only: `{ "status": "ok", "ollama": "ok" }`.

### Cost Budgets

The personality editor has fields for a daily and a monthly limit in USD (**Brain - Intellect > Cost Budget**). The gateway compares them with the costs of the personality in the [provider accounts](#provider-accounts). From 80 % on it feeds the alert rules, and at 100 % the chat answers `429` until the next day or month (UTC). The sums are read every 30 seconds, so a few more requests can get through. The costs are estimates from the list prices of the models; local models count as free. For a limit over all personalities, set one with your provider, or `model.maxTokensPerDay` in the configuration file of the gateway.

### Context Overflow Strategy

Controls what happens when a conversation exceeds the model's context window.

| Strategy | Behavior |
|----------|----------|
| **Summarise** (default) | Compact oldest messages using the context compactor |
| **Truncate** | Drop oldest non-system messages until under 80% of the context limit |
| **Error** | Reject the request (413 for REST, SSE error for streaming) |

Configure in the personality editor, under **Brain - Intellect > Context Overflow**.

### Local Model Refresh

The list of models is kept for 60 seconds. After pulling or deleting an Ollama model, the updated model list appears within one minute.
