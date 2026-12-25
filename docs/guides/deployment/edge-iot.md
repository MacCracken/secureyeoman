# Edge/IoT Binary

Deploy SecureYeoman to edge and IoT devices with `secureyeoman-edge` — a static Rust binary (`sy-edge`, ~8 MB) with zero runtime dependencies. Runs on any Linux target including the 10 MB AGNOS edge container.

---

## Installation

### Install script (recommended)

```bash
curl -fsSL https://secureyeoman.ai/install | bash -s -- --edge
```

This downloads the correct binary for your architecture (currently linux-x64) and places it in `/usr/local/bin/`.

### Build from source

```bash
git clone https://github.com/maccracken/secureyeoman.git
cd secureyeoman
./scripts/build-binary.sh --edge
# Outputs: dist/secureyeoman-<date>-edge-linux-x64
```

Cross-compilation for arm64/armv7/riscv64 will return in a follow-up; the native-arch Rust build is statically linked.

---

## Configuration

Configuration is handled through environment variables and CLI flags. Port, host and log level are read from the environment only when the binary runs without a subcommand; `secureyeoman-edge start` takes them from its flags.

| Env Var | CLI Flag | Default | Description |
|---------|----------|---------|-------------|
| `SECUREYEOMAN_EDGE_PORT` | `--port` | `18891` | Listen port |
| `SECUREYEOMAN_EDGE_HOST` | `--host` | `0.0.0.0` | Bind address |
| `SECUREYEOMAN_EDGE_LOG_LEVEL` | `--log-level` | `info` | Log level (debug/info/warn/error) |
| `SECUREYEOMAN_PARENT_URL` | `--parent` | — | Parent instance URL |
| `SECUREYEOMAN_EDGE_API_TOKEN` | — | — | Bearer token for auth (required) |
| `SECUREYEOMAN_EDGE_TOKEN` | `--token` (`register` only) | — | API key (`sck_…`) or login token of the parent, for registration and heartbeats |
| `SECUREYEOMAN_EDGE_URL` | — | — | Address at which the parent reaches the node, when that is not where it listens (container, NAT, TLS proxy) |

LLM and messaging providers auto-configure from standard env vars (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `OLLAMA_URL`, `SLACK_WEBHOOK_URL`, `DISCORD_WEBHOOK_URL`, `TELEGRAM_BOT_TOKEN`, etc.).

---

## Quick Start

```bash
# Keep this token: every call to the node's API needs it
export SECUREYEOMAN_EDGE_API_TOKEN="$(openssl rand -hex 32)"

# Start the edge node
secureyeoman-edge start --port 18891 --parent https://hub.example.com

# In another terminal, verify it's running
curl http://localhost:18891/health
```

---

## A2A Registration

An edge node registers with a parent instance as a peer of its Agent-to-Agent network.

### Register with a parent instance

```bash
secureyeoman-edge register \
  --parent https://hub.example.com \
  --token "token-from-parent"
```

The token is an API key of the parent with the role `operator` or higher, or any role with the permission `agents:write`. A node that was started with a parent registers by itself, and tries again every minute until the parent answers. It keeps running without its parent. What the parent does depends on the server:

- **`sy-core`** (newer than 0.5.5) adds the node to its fleet. A node that listens on all interfaces is registered under the address it called from. The node then sends a heartbeat every minute with the same key, and `lastHeartbeat` in the fleet shows when it was last heard from. A node that falls silent is not marked as offline.
- **The TypeScript gateway** takes only nodes on its own machine, and no heartbeats. Start the node with `--host 127.0.0.1`, or set `SECUREYEOMAN_EDGE_URL=http://127.0.0.1:18891`.

Set `SECUREYEOMAN_EDGE_URL` too if the parent cannot reach the node at the address it called from, or if the node listens on a loopback address and the parent runs on another machine: without it, such a node does not register.

### Trust levels

A peer is `untrusted`, `verified` or `trusted`. A node that registers at `sy-core` stays `untrusted` until an administrator changes that (`PUT /api/v1/a2a/peers/<id>/trust`). The level is a mark for the administrator: peers do not carry out tasks for each other yet.

### mDNS discovery

Not implemented yet: nodes do not advertise `_secureyeoman._tcp` on the LAN (the node logs a warning at start). Register nodes with their parent explicitly.

---

## Key Features

### Sandboxed Command Execution

Run read-only inspection commands: `ls`, `cat`, `head`, `tail`, `wc`, `grep`, `df`, `du`, `uname`, `hostname`, `ip`, `ss`, `ps`, `top`, `free`, `lsblk`, `lscpu` and `sensors` (`GET /api/v1/exec/allowed` lists them). No shell is involved: `command` is a bare program name and `args` are passed as-is.

```bash
curl -X POST http://localhost:18891/api/v1/exec \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"command": "df", "args": ["-h"], "timeout_seconds": 5}'
```

- `workspace` (optional) sets the working directory; it must resolve under `/tmp` or `/home`.
- `timeout_seconds` defaults to 30 and is clamped to 1–300; stdout and stderr are each capped at 1 MiB (`truncated` reports a cut).
- Tools that can change the system may only show: `ip` takes a spelled-out object (`addr`, `link`, `route`, `neigh`, `rule`, `maddr`) with `show`/`list` (or `route get`), and no `-n`, `-batch` or `-force`, so `ip netns exec` and `ip link set` are refused; `ss` refuses `-D` (writes a file), `-K` (kills sockets), `-F` and `-N`; `hostname` takes display options only; `sensors` refuses `-s`.
- Commands run with an empty environment (a fixed `PATH`, `LANG` and `TERM`), and the edge process is non-dumpable on Linux, so a command cannot read the node's tokens or API keys from `/proc`.
- Run the node as an unprivileged user: the allowed readers can read any file the node's user can.

### Interval Scheduler

Not implemented yet: `POST /api/v1/scheduler/tasks` validates the task and answers `501 Not Implemented` without scheduling anything. `GET` lists no tasks.

### Outbound Messaging

Send notifications to Slack (`SLACK_WEBHOOK_URL`), Discord (`DISCORD_WEBHOOK_URL`) or Telegram (`TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID`) with `POST /api/v1/messaging/send` (`{"target", "text"}`) or `POST /api/v1/messaging/broadcast`. `GET /api/v1/messaging/targets` lists targets without their URLs or tokens, and send errors never include the URL.

### Multi-Provider LLM

`POST /api/v1/llm/complete` (`{"prompt", "provider"?, "model"?, "max_tokens"?}`) uses the providers configured by environment: OpenAI-compatible (`OPENAI_API_KEY`, `OPENAI_BASE_URL`), Anthropic (`ANTHROPIC_API_KEY`), Ollama (`OLLAMA_URL`) and OpenRouter (`OPENROUTER_API_KEY`). Provider URLs come only from that configuration, never from the request.

### Persistent Memory

Namespaced key-value store with optional TTL, backed by a JSON file. Limits: 1 MiB per value, 10,000 entries.

```bash
# Write
curl -X PUT http://localhost:18891/api/v1/memory/sensors/temperature \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"value": "22.5", "ttl_seconds": 3600}'

# Read
curl -H "Authorization: Bearer $TOKEN" http://localhost:18891/api/v1/memory/sensors/temperature
```

### System Metrics

CPU, memory and disk usage are sampled every 10 seconds into a ring buffer (one hour). `GET /api/v1/metrics` returns the latest sample, `GET /api/v1/metrics/history?minutes=N` the history, and the unauthenticated `GET /api/v1/metrics/prometheus` the latest sample in Prometheus text format. Requests read the stored sample; nothing scans the system per request.

### Capability Detection

The node auto-detects CPU, GPU (NVIDIA/AMD/Intel), memory, architecture, and OS. A deterministic node ID is derived from hostname + architecture. Add custom tags for fleet filtering.

---

## Fleet Management

`sy-core` lists the nodes that registered, with their hardware, version and tags. The dashboard has no page for them yet.

```bash
curl https://hub.example.com/api/v1/edge/nodes -H "Authorization: Bearer $ADMIN_TOKEN"
```

A TypeScript gateway knows its nodes as peers (`GET /api/v1/a2a/peers`). Its fleet has only the nodes that were entered with `POST /api/v1/edge/nodes/register`.

---

## OTA Updates

Not implemented yet. With a parent configured, the node asks it hourly whether a newer build exists and logs the answer (a failed check is logged as a failure, not as "no update"); it downloads nothing. `GET /api/v1/update/check` answers `501 Not Implemented` with the running version. Update nodes with your package manager or image pipeline.

---

## Security Considerations

- **Auth is mandatory.** Set `SECUREYEOMAN_EDGE_API_TOKEN` before starting; without it every endpoint but `/health` and the Prometheus metrics answers 503, unless `SY_EDGE_DEV_MODE=true` explicitly allows unauthenticated access on a trusted network. Tokens are compared in constant time.
- **Rate limiting:** 100 requests/second per peer address with bursts up to 200, applied before authentication. At most 10,000 addresses are tracked; past that, idle entries are dropped and new addresses wait.
- **The parent's certificate is not pinned.** The node writes a `parent-cert-pin.hex` and logs a pin, but it is made from the parent's URL and never checked. An `https://` parent is verified like any other site, so give it a certificate that the node's system trusts; over `http://` the token can be read on the way.
- **Command execution:** see [Sandboxed Command Execution](#sandboxed-command-execution) — an allowlist of read-only tools, argument policies for the ones that could change the system, no inherited environment, and a non-dumpable node process.
- **Secret redaction:** Messaging target URLs and tokens are never returned in API responses or errors.
- **Error sanitization:** Internal error details are stripped from HTTP responses to prevent information leakage.

---

## Legacy TypeScript Edge Runtime

A TypeScript `EdgeRuntime` still lives at `packages/core/src/edge/` from the Node-based era, but it is **not** the shipping edge for 0.5.0+ — the Rust `sy-edge` binary (this page's subject) replaces it. The TS runtime is retained only for the few TS packages that still import it during the migration and will be removed once the last caller is ported.

`secureyeoman edge start` runs it. It answers `/health`, its capabilities and heartbeats, needs no database, and refuses tasks with `501`. It registers with `SECUREYEOMAN_PARENT_URL` using `SECUREYEOMAN_EDGE_TOKEN`; a TypeScript gateway on another machine needs `SECUREYEOMAN_EDGE_URL`, an address with a host name at which it reaches the node.
