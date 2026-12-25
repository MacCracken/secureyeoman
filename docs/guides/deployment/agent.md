# Agent Runtime

`secureyeoman agent` runs one personality behind a small HTTP API: chat with an AI provider, without dashboard, brain or training. It works on its own or with a parent SecureYeoman instance, whose users may then call it and whose knowledge it can ask for.

It needs a PostgreSQL database of its own (`DATABASE_HOST`, `DATABASE_NAME`, `DATABASE_USER`, `POSTGRES_PASSWORD`), `SECUREYEOMAN_ADMIN_PASSWORD`, which encrypts the keys it stores there, and the credentials of an AI provider.

---

## Start

```bash
# On this machine only
secureyeoman agent start --host 127.0.0.1

# For other machines: callers have to send this token
export SECUREYEOMAN_AGENT_API_TOKEN="$(openssl rand -hex 32)"
secureyeoman agent start

curl http://localhost:8099/api/v1/agent/chat \
  -H "Authorization: Bearer $SECUREYEOMAN_AGENT_API_TOKEN" \
  -d '{"message": "Hello"}'
```

With compose, `sy-agent` starts next to a parent, or alone with an empty `SECUREYEOMAN_PARENT_URL`:

```bash
SECUREYEOMAN_PARENT_URL= SECUREYEOMAN_AGENT_API_TOKEN=... \
  docker compose --env-file .env.dev --profile agent up -d
```

`--personality <name>` picks a personality of the agent's database; the default is the active one.

| Variable | Default | Description |
|----------|---------|-------------|
| `SECUREYEOMAN_AGENT_API_TOKEN` | none | Token that callers send as `Authorization: Bearer` |
| `SECUREYEOMAN_PARENT_URL` | none | Parent instance |
| `SECUREYEOMAN_AGENT_TOKEN` | none | The agent's API key at the parent |
| `SECUREYEOMAN_AGENT_URL` | loopback | Address at which the parent reaches the agent |
| `SECUREYEOMAN_AGENT_TAGS` | none | Comma-separated tags shown with the capabilities |
| `SECUREYEOMAN_PROVIDER`, `SECUREYEOMAN_MODEL`, `SECUREYEOMAN_BASE_URL` | config | AI provider. Its key comes from the provider's own variable, such as `OPENAI_API_KEY` |

---

## Who may call

| Agent | Callers |
|-------|---------|
| with `SECUREYEOMAN_AGENT_API_TOKEN` | whoever sends the token |
| with a parent | users of the parent, who send their session token or API key as `Authorization: Bearer`, with the permissions they have there |
| neither | every program of the same machine, but no web page. The agent starts on a loopback address only |

Users with a custom role of the parent get `403`: the agent knows only the built-in roles. The token and the parent can be combined. `/health`, `/.well-known/a2a-agent` and heartbeats are open.

---

## With a parent

1. On a TypeScript gateway, enable A2A (`a2a.enabled: true` in its config).
2. Create an API key with the role `operator` there and give it to the agent. It registers the agent, checks the tokens of callers and reads the knowledge:

   ```bash
   curl -X POST https://sy.example.com/api/v1/auth/api-keys \
     -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
     -d '{"name": "agent", "role": "operator"}'
   ```

3. Unless both run on the same machine, tell the parent where the agent is. Use a host name: the parent refuses private IP addresses.

   ```bash
   export SECUREYEOMAN_PARENT_URL=https://sy.example.com
   export SECUREYEOMAN_AGENT_TOKEN=sck_...
   export SECUREYEOMAN_AGENT_URL=http://agent-1.example.com:8099
   secureyeoman agent start
   ```

The agent registers at each start and stays the same peer. If that fails, for example because the parent does not reach the address, it logs a warning and runs on. `secureyeoman agent register` repeats the registration for a running agent; give it the `--port` of the agent. A parent on the same machine trusts the agent. Elsewhere it is an **untrusted** peer until an administrator changes that (`PUT /api/v1/a2a/peers/<id>/trust`). `sy-core` takes no loopback addresses, so it needs `SECUREYEOMAN_AGENT_URL` on the same machine too.

The agent keeps the parent's answer about a token for 5 minutes. A TypeScript gateway takes 5 such requests a minute from one address; beyond that, callers with a new token get `503`.

---

## API

| Route | Permission at the parent | Description |
|-------|--------------------------|-------------|
| `POST /api/v1/agent/chat` | `chat:execute` | `{"message"}`. Each message stands alone: the agent keeps no conversation |
| `POST /api/v1/agent/knowledge` | `brain:read` | `{"query", "personalityId"?, "limit"?, "types"?}`: memories and knowledge of the parent |
| `GET /api/v1/agent/models` | `model:read` | Provider and model |
| `GET /api/v1/agent/personality` | `soul:read` | Active personality |
| `GET /api/v1/a2a/capabilities` | `agents:read` | Hardware and tags |
| `POST /api/v1/a2a/receive` | `agents:write` | A2A messages. Tasks (`a2a:delegate`) are answered with `501`: the agent does not carry them out yet |
| `GET /health` | none | Status |

The agent's audit events are kept in memory and are gone when it stops. They are not sent to the parent.
