# Agent-to-Agent (A2A) Delegation

This guide covers two things: **sub-agent delegation** (one agent handing a task to another on the same instance) and **A2A networking** (a list of other agents, called peers, and messages to them).

Sub-agent delegation works. With A2A, instances can be registered with each other, but **no SecureYeoman server carries out a task that a peer sends it**.

---

## Sub-Agent Delegation

A subtask is handed to a lightweight **agent profile** — a focused agent with its own system prompt, model and token budget. On the TypeScript gateway, a personality can do this during a chat: it waits for the result and incorporates it into its own response. On `sy-core`, the Rust server, delegations are started through the API, crews and workflows; the profile answers with one model call and has no tools.

### Prerequisites

Sub-agent delegation switched on in **Administration → Security**, card **Sub-Agent Delegation** (`allowSubAgents` in the security policy; off by default). On the gateway, a personality delegates only if it is allowed to as well: in its editor under **Body - Endowments → Resources → Orchestration**, switch on **Sub-Agent Delegation**. `sy-core` sends delegations to the model gateway at `HOOSH_URL` or `AGNOS_GATEWAY_URL` (default `http://127.0.0.1:8088`).

### Creating an Agent Profile

Profiles are the "workers" — they define what a sub-agent can do.

**Dashboard:** Agents → Swarm → Profiles → New Profile

**API:**
```bash
curl -X POST https://your-instance/api/v1/agents/profiles \
  -H "Authorization: Bearer <jwt>" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "data-analyst",
    "description": "Specializes in interpreting numerical data and trends",
    "systemPrompt": "You are a data analyst. Given data or results, produce clear insights.",
    "maxTokenBudget": 50000
  }'
```

Optional fields: `allowedTools` (MCP tools the profile may use; empty means all; used by the gateway only) and `defaultModel`. Skills are added with `POST /api/v1/agents/profiles/<id>/skills`. `sy-core` adds them to the prompt of every delegation, the gateway only to those of swarms.

Built-in profiles: `researcher`, `coder`, `analyst`, `summarizer`, `vision-analyst`, `intent-engineer`, `context-engineer`, `prompt-crafter`, `spec-engineer`, `Reviewer`.

### Triggering Delegation

On the TypeScript gateway the personality has a `delegate_task` tool and decides when to use it. You can ask explicitly:

```
"Delegate the research to the researcher agent, then summarize the findings"
```

Delegation via API, on both servers:

```bash
curl -X POST https://your-instance/api/v1/agents/delegate \
  -H "Authorization: Bearer <jwt>" \
  -H "Content-Type: application/json" \
  -d '{
    "profile": "researcher",
    "task": "Find all public APIs for getting current BTC price",
    "context": "optional text the agent should know",
    "maxTokenBudget": 20000
  }'
```

`profile` is the name or the id of a profile. `timeout` (milliseconds) and `maxDepth` (1–10, default 3) are optional.

The request waits until the agent is done and returns `{ delegationId, profile, status, result, error, tokenUsage, durationMs, subDelegations }`.

### Monitoring Delegations

```bash
# List recent delegations
curl -H "Authorization: Bearer <jwt>" \
  https://your-instance/api/v1/agents/delegations

# Get active delegations (for the Agent World widget)
curl -H "Authorization: Bearer <jwt>" \
  https://your-instance/api/v1/agents/delegations/active

# Get delegation detail (including result)
curl -H "Authorization: Bearer <jwt>" \
  https://your-instance/api/v1/agents/delegations/<id>

# Get message stream for a delegation
curl -H "Authorization: Bearer <jwt>" \
  https://your-instance/api/v1/agents/delegations/<id>/messages

# Cancel a running delegation
curl -X POST -H "Authorization: Bearer <jwt>" \
  https://your-instance/api/v1/agents/delegations/<id>/cancel
```

### Dashboard — Swarm Tab

**Agents → Swarm** shows:
- **Active** — running delegations as live cards
- **History** — past delegations with status badges and result previews
- **Profiles** — profile management
- **Swarms** — when agent swarms are allowed, see [Swarms](../platform-features/swarms.md)

The button **Delegate Task** starts a delegation.

Active delegations also appear in the **Agent World** widget as animated sub-agent cards.

---

## A2A (Agent-to-Agent) Networking

A2A is a list of other agents with their address, status, capabilities and trust level, plus a message history.

What works, and what does not:

| | TypeScript gateway | `sy-core` |
|---|---|---|
| Register, list and remove peers, set the trust level | Yes | Yes |
| Send a task to a peer | The message is sent without credentials. Another gateway refuses it, and no SecureYeoman runtime carries it out | No, answers 501 |
| Carry out a task from a peer | No, answers 501 | No, does not accept A2A messages |
| Find peers | Only addresses from the configuration | No, answers 501 |

### Prerequisites

- On the gateway, `a2a.enabled: true` in `secureyeoman.yaml`. Without it the A2A endpoints do not exist. `sy-core` always has them.
- **A2A Networks** switched on in **Administration → Security**, card **Sub-Agent Delegation** (`allowA2A` in the security policy). The switch appears once **Sub-Agent Delegation** is on. It shows the **A2A Network** tab in the dashboard. On the gateway it also lets personalities use the `a2a_connect` and `a2a_send` tools, if **A2A Networks** is on in their editor too. It does not close the API.

### Registering a Peer

**Dashboard:** Agents → A2A Network → Add Peer

**API:**
```bash
curl -X POST https://your-instance/api/v1/a2a/peers \
  -H "Authorization: Bearer <jwt>" \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://peer-instance.example.com",
    "name": "Research Node"
  }'
```

The server asks the address for `/.well-known/a2a-agent` to learn its id and capabilities. If nothing answers there, the peer is stored with the status `unknown`. A full SecureYeoman server does not describe itself at that address; the agent and edge runtimes do.

A peer that you add is `untrusted` at first. The trust levels are `untrusted`, `verified` and `trusted`. They are labels for you: nothing is allowed or refused because of them.

### Sending a Task to a Peer (TypeScript Gateway)

```bash
curl -X POST https://your-instance/api/v1/a2a/delegate \
  -H "Authorization: Bearer <jwt>" \
  -H "Content-Type: application/json" \
  -d '{
    "peerId": "<peer-id>",
    "task": "Summarize the latest changes to our internal API docs"
  }'
```

The gateway posts the message to `<peer url>/api/v1/a2a/receive`. It is useful only for a peer of your own that takes the message without a login and acts on it. If the peer refuses it or does not answer within 10 seconds, the request ends with 404, "Peer not found or unreachable". A success means that the peer took the message; there is no result.

To use the capabilities of another SecureYeoman instance, see [Federation](federation.md).

### A2A Capabilities

```bash
# List the capabilities of this instance
curl -H "Authorization: Bearer <jwt>" \
  https://your-instance/api/v1/a2a/capabilities
```

The gateway answers with a fixed list, `sy-core` with an empty one. The capabilities of a peer are part of its entry in `GET /api/v1/a2a/peers`.

### Monitoring A2A Messages

```bash
# List A2A message history
curl -H "Authorization: Bearer <jwt>" \
  "https://your-instance/api/v1/a2a/messages?peerId=<peer-id>&limit=50"
```

### Trust Management

```bash
# Update trust level for an existing peer
curl -X PUT https://your-instance/api/v1/a2a/peers/<id>/trust \
  -H "Authorization: Bearer <jwt>" \
  -H "Content-Type: application/json" \
  -d '{ "trustLevel": "verified" }'

# Remove a peer
curl -X DELETE -H "Authorization: Bearer <jwt>" \
  https://your-instance/api/v1/a2a/peers/<id>
```

### Discovery (TypeScript Gateway)

```bash
curl -X POST https://your-instance/api/v1/a2a/discover \
  -H "Authorization: Bearer <jwt>"
```

This asks the addresses in `a2a.trustedPeers` in `secureyeoman.yaml` to describe themselves and registers those that answer. Peers on the local network are not found by themselves: the discovery method `mdns` finds nothing.

### Command Line

`secureyeoman a2a` lists, adds and removes peers, sets the trust level and shows the messages. Run it with `--help` for the options.

---

## API Reference Summary

### Sub-Agent Delegation

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/agents/profiles` | List agent profiles |
| `POST` | `/api/v1/agents/profiles` | Create profile |
| `GET` | `/api/v1/agents/profiles/:id` | Get profile |
| `PUT` | `/api/v1/agents/profiles/:id` | Update profile |
| `DELETE` | `/api/v1/agents/profiles/:id` | Delete profile |
| `POST` | `/api/v1/agents/delegate` | Start a delegation |
| `GET` | `/api/v1/agents/delegations` | List delegations |
| `GET` | `/api/v1/agents/delegations/active` | Active delegations only |
| `GET` | `/api/v1/agents/delegations/:id` | Delegation detail + result |
| `GET` | `/api/v1/agents/delegations/:id/messages` | Message stream |
| `POST` | `/api/v1/agents/delegations/:id/cancel` | Cancel delegation |

### A2A Networking

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/a2a/peers` | List peers |
| `POST` | `/api/v1/a2a/peers` | Add peer |
| `DELETE` | `/api/v1/a2a/peers/:id` | Remove peer |
| `PUT` | `/api/v1/a2a/peers/:id/trust` | Update trust level |
| `POST` | `/api/v1/a2a/discover` | Ask the configured peers (gateway only) |
| `GET` | `/api/v1/a2a/capabilities` | List capabilities of this instance |
| `POST` | `/api/v1/a2a/delegate` | Send a task to a peer (gateway only) |
| `GET` | `/api/v1/a2a/messages` | A2A message history |

---

## Security Considerations

- **Sub-agent delegation**: sub-agents use the AI provider keys of the server. On the gateway, a profile with an empty `allowedTools` list may use every MCP tool. List the tools to limit it.
- **Policy enforcement**: `allowSubAgents` is enforced by the server, whatever the AI model requests. `allowA2A` only controls the tools and the dashboard tab, see above.
- **A2A messages** are neither signed nor encrypted by SecureYeoman. Use HTTPS addresses.
- **SSRF protection**: A2A peer URLs with private or loopback addresses are rejected. The endpoint `POST /api/v1/a2a/peers/local` is the exception: on the gateway it registers an agent on `localhost`, and on `sy-core` edge nodes announce themselves there.
