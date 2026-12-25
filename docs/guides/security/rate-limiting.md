# Rate Limiting

Both servers limit how many requests a client can send. The limits differ: `sy-core` (Rust) is what `Dockerfile` and `docker-compose.yml` build, the TypeScript gateway is what the released binaries and the published container image contain. The MCP service has a limit of its own for tool calls.

When a limit is exceeded the API returns **429 Too Many Requests**. The `Retry-After` header says after how many seconds to try again, see [Response Headers](#response-headers).

---

## Limits of sy-core

`sy-core` counts requests per client address in windows of 60 seconds:

| Requests | Max per minute |
|----------|----------------|
| Login, token refresh, password reset, emergency access, federation tokens, WebAuthn checks, single sign-on | 5 |
| Everything under `/api/v1/chat` | 30 |
| All other requests | 600 |

The health endpoints are not limited. The limits are fixed: there is no setting for them, and each instance counts on its own.

A client that keeps sending login requests past the limit can be blocked entirely for an hour.

---

## Limits of the TypeScript gateway

These limits per client address apply to every request under `/api/`:

| Requests | Window | Max requests |
|----------|--------|--------------|
| `/api/v1/auth/*`, except what a signed-in user manages there: API keys, roles, connected accounts, sign-in providers and passkeys | 60 s | 5 |
| `/api/v1/auth/verify` | 60 s | 600 |
| `/api/v1/terminal/*` | 60 s | 10 |
| `/api/v1/workflows/{id}/run` | 60 s | 10 |
| All others | 60 s | 100 |

These rules come on top:

| Rule | Window | Max requests | Key type |
|------|--------|-------------|----------|
| `auth_attempts` (login) | 15 min | 5 | per IP |
| `auth_refresh` | 60 s | 10 | per IP |
| `auth_reset_password` | 60 min | 3 | per IP |
| `chat_requests` | 60 s | 30 | per user |
| `task_creation` | 60 s | 20 | per user |

`/api/v1/auth/break-glass` accepts 5 requests per address in 15 minutes.

`rateLimitConfig` in the resource policy of a personality can add a lower chat limit (`chatRequestsPerMinute`) or switch the chat limits off for it (`enabled: false`).

### Configuration

The gateway reads its settings from `security.rateLimiting` in `secureyeoman.yaml`:

```yaml
security:
  rateLimiting:
    authLoginMaxAttempts: 5     # Login attempts per window
    authLoginWindowMs: 900000   # Login window (15 min)
    redisUrl: redis://redis:6379    # If set, use the Redis-backed limiter
    redisPrefix: secureyeoman:rl    # Key prefix in Redis
```

The login limit can also be set in the environment:

```bash
SECUREYEOMAN_AUTH_LOGIN_MAX_ATTEMPTS=5
SECUREYEOMAN_AUTH_LOGIN_WINDOW_MS=900000
```

There is no environment variable for the Redis address.

### In-Memory Mode (Default)

The counters are kept in the memory of the process. This mode is suitable for single-instance deployments.

**Limitation**: state is not shared across processes. If you run multiple instances behind a load balancer, each instance tracks its own counters.

### Redis Mode

With `redisUrl` set, the rules of both tables are counted in Redis sorted sets and shared by all instances.

While Redis cannot be reached, or takes longer than a second to answer, each instance counts in its own memory with the same limits. The log says when that starts and when Redis is back.

---

## Response Headers

`sy-core` sends `X-RateLimit-Remaining` with every answer, and `Retry-After` with a 429.

The gateway sends no such headers with other answers. A 429 from the limits per client address has all three:

```
HTTP/1.1 429 Too Many Requests
Retry-After: 60
X-RateLimit-Remaining: 0
X-RateLimit-Reset: 1709130000000
```

`X-RateLimit-Reset` is a time in milliseconds. A 429 for login, token refresh and password reset has only `Retry-After`, one for chat or emergency access none of them.

---

## MCP Tool Rate Limiting

The MCP service limits the calls of each tool. The limit is the number of calls per second and is set with `MCP_RATE_LIMIT_PER_TOOL` (default: 30).

When a tool call is rate-limited, the tool returns an `isError: true` response:

```json
{
  "content": [{ "type": "text", "text": "Rate limit exceeded for \"kb_search\". Retry after 25ms." }],
  "isError": true
}
```

---

## Metrics

On the gateway, `GET /api/v1/metrics` contains the number of refused requests since the start:

```json
{
  "security": {
    "rateLimitHitsTotal": 12,
    "blockedRequestsTotal": 12
  }
}
```

The dashboard shows them under **Administration → General → Rate Limiting**.

On `sy-core` these two figures are `null`. The number is in the Prometheus metrics at `/metrics`, as `secureyeoman_rate_limit_hits_total`.

---

## Troubleshooting

### All requests returning 429

If legitimate requests are being blocked, check whether a proxy or load balancer makes every client share its address:

- On `sy-core`, list the proxy in `SECUREYEOMAN_TRUSTED_PROXIES` (see [the deployment guide](../../deployment.md)). Without it `X-Forwarded-For` is ignored.
- The gateway never uses `X-Forwarded-For`, so all clients behind a proxy share one limit.

On the gateway, also check the `auth_attempts` window (15 min) — a burst of login failures from the same IP can block subsequent legitimate logins.

### Rate limits not shared across instances

On the gateway, check that `security.rateLimiting.redisUrl` is configured and the Redis instance is reachable from all instances. As long as the gateway cannot reach it, the last message about it in the log is `Redis for rate limiting cannot be reached; this process counts on its own until it can`. `sy-core` cannot share limits.

### Relaxing the login limit of the gateway for development

```bash
SECUREYEOMAN_AUTH_LOGIN_MAX_ATTEMPTS=100
SECUREYEOMAN_AUTH_LOGIN_WINDOW_MS=1000
```

The limit of 5 requests a minute for `/api/v1/auth/*` stays.
