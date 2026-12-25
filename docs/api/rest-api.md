# REST API Reference

> The HTTP routes of SecureYeoman

This page describes the main groups of routes, not every route. The [OpenAPI file](openapi.yaml) lists more of them. For real-time events, see:
- [WebSocket API](websocket-api.md) - Real-time WebSocket channels

## Two Servers

SecureYeoman has two servers, which share most paths:

- **sy-core** is what `docker-compose.yml` and the `Dockerfile` build (`crates/sy-core`).
- **The gateway** is what the released binaries and the published container image contain (`packages/core`).

Where they differ, this page says which one it means. What is not marked is the same on both.

sy-core has routes for things it cannot do yet. They answer `501` and say what is missing:
```json
{
  "error": "Not implemented",
  "message": "Triggers cannot be created: this server does not run them yet"
}
```

Some of these routes, such as the OAuth ones, put the explanation into `error` and have no `message`.

Without a database, the routes of sy-core that need one answer `503` with `{ "error": "Database not available" }`. A path that a server does not have answers `404`.

## Quick Links

| Category | Description |
|----------|-------------|
| [Authentication](#authentication) | JWT and API key auth |
| [Tasks](#tasks) | Task CRUD and execution |
| [Metrics](#metrics) | System metrics and monitoring |
| [Brain](#brain-system) | Memory, knowledge, heartbeat, and sync |
| [Soul](#soul-system) | Personality and skills |
| [Integrations](#integrations) | Platform integrations |
| [Agents](#agents) | Sub-agent profiles and delegation |
| [Extensions](#extensions) | Lifecycle hooks, webhooks, and extension management |
| [Execution](#execution) | Code execution and session management |
| [A2A](#a2a-protocol) | Agent-to-Agent discovery, delegation, and messaging |
| [MCP Servers](#mcp-servers) | MCP server management and tool discovery |
| [Proactive](#proactive-assistance) | Triggers, suggestions, and pattern learning |

## Related Documentation

- [Getting Started Guide](../guides/getting-started/getting-started.md)
- [Configuration Reference](../configuration.md)
- [Deployment Guide](../deployment.md)
- [Troubleshooting Guide](../troubleshooting.md)
- [Security Model](../guides/security/security-model.md)

---

## Base URL

```
http://localhost:18789
```

Both servers listen on port 18789 by default.

## Authentication

### JWT Authentication

```bash
# Login
curl -X POST http://localhost:18789/api/v1/auth/login \
  -H "Content-Type: application/json" \
  -d '{"password": "your-admin-password"}'

# Use token in requests
curl -X GET http://localhost:18789/api/v1/tasks \
  -H "Authorization: Bearer <jwt-token>"
```

### API Key Authentication

```bash
curl -X GET http://localhost:18789/api/v1/tasks \
  -H "X-API-Key: <api-key>"
```

### Permissions

Permissions are written `resource:action`, for example `tasks:read`. Each route below names the one it needs. `GET /api/v1/auth/roles` lists what each role may do. "Administrator only" means that no other built-in role has access.

Without a valid token or key, a route answers `401`; without the permission, `403`.

---

## Endpoints

### Health

#### GET /health

Health check endpoint - no authentication required.

**Response**
```json
{
  "status": "ok",
  "version": "0.5.5",
  "uptime": 3600000,
  "networkMode": "local",
  "checks": {
    "database": true,
    "auditChain": true
  }
}
```

- `uptime` is in milliseconds.
- `networkMode` is `local`, `lan` or `public`.
- On the gateway, `checks` also has `application`. If a check fails, `status` is `error` and the answer is a `503`.
- On sy-core, `status` is `degraded` if a check fails, and the answer is always a `200`. It also has `uptimeSeconds` and `environment`.

`GET /health/live` answers `{ "status": "ok" }` while the process runs. `GET /health/ready` answers `503` while the database cannot be reached. The gateway also has `GET /health/deep`.

---

### Authentication

#### POST /api/v1/auth/login

Login with admin password to get JWT tokens.

**Request Body**
```json
{
  "password": "your-admin-password",
  "rememberMe": false
}
```

`rememberMe` is optional; the tokens then last longer.

**Response**
```json
{
  "accessToken": "eyJ...",
  "refreshToken": "eyJ...",
  "expiresIn": 3600,
  "tokenType": "Bearer"
}
```

#### POST /api/v1/auth/refresh

Exchange a refresh token for a new pair of tokens. A refresh token works once.

**Request Body**
```json
{
  "refreshToken": "eyJ..."
}
```

**Response** — the same four fields as a login:
```json
{
  "accessToken": "eyJ...",
  "refreshToken": "eyJ...",
  "expiresIn": 3600,
  "tokenType": "Bearer"
}
```

#### POST /api/v1/auth/logout

Revoke the access token of the request.

**Headers**
- `Authorization: Bearer <access-token>`

On sy-core, send `{ "refreshToken": "eyJ..." }` as the body to revoke the refresh token too.

**Response**: `204 No Content` on sy-core. The gateway answers:
```json
{
  "message": "Logged out"
}
```

#### POST /api/v1/auth/verify

Check a JWT or an API key and return whose it is. Used between services, for example by the MCP service.

**Required Permissions**: `auth:verify` on sy-core, `auth:read` on the gateway

**Request Body**
```json
{
  "token": "<token-or-api-key-to-verify>",
  "resource": "tasks",
  "action": "read"
}
```

`resource` and `action` are optional. With them, the answer also has `authorized`: whether the token may do that.

**Response (valid)**
```json
{
  "valid": true,
  "userId": "admin",
  "role": "admin",
  "permissions": ["*:*"],
  "authorized": true
}
```

sy-core also returns `sub`, `tokenType` (`access` or `api_key`), `exp`, `iat` and `jti`.

**Response (invalid)**: `{ "valid": false }`. sy-core sends it with a `401` and an `error` text, the gateway with a `200`.

#### GET /api/v1/auth/me

Get the signed-in user. sy-core only.

**Headers**
- `Authorization: Bearer <access-token>`

**Response**
```json
{
  "userId": "admin",
  "role": "admin",
  "permissions": ["*:*"],
  "authMethod": "Jwt"
}
```

`authMethod` is `Jwt` or `ApiKey`.

#### POST /api/v1/auth/reset-password

Change the admin password. All sessions end. Gateway only: sy-core answers `501`; there, set `SECUREYEOMAN_ADMIN_PASSWORD_HASH` and restart.

**Request Body**
```json
{
  "currentPassword": "old-password",
  "newPassword": "new-password-of-12-or-more"
}
```

---

### API Keys

#### POST /api/v1/auth/api-keys

Create new API key.

**Required Permissions**: `auth:write`

**Request Body**
```json
{
  "name": "My API Key",
  "role": "viewer",
  "expiresInDays": 90
}
```

`role` is what the key may do; it cannot be more than the role of the one who creates it (`403`). Without `expiresInDays` the key does not expire.

**Response** (201)
```json
{
  "id": "0199a1b2-...",
  "name": "My API Key",
  "key": "sck_...",
  "rawKey": "sck_...",
  "prefix": "sck_abcd",
  "role": "viewer",
  "createdAt": "2026-02-11T00:00:00.000Z",
  "expiresAt": "2026-05-12T00:00:00.000Z"
}
```

`key` is shown only this once. `rawKey` has the same value.

#### GET /api/v1/auth/api-keys

List the API keys, without the keys themselves. sy-core lists the keys of all users, the gateway only your own.

**Required Permissions**: `auth:read`

**Response**
```json
{
  "keys": [
    {
      "id": "0199a1b2-...",
      "name": "My API Key",
      "prefix": "sck_abcd",
      "role": "viewer",
      "createdAt": "2026-02-11T00:00:00.000Z",
      "expiresAt": "2026-05-12T00:00:00.000Z",
      "lastUsedAt": null
    }
  ]
}
```

`expiresAt` is `null` for a key that does not expire, and `lastUsedAt` for one that was never used. The gateway leaves both out in that case.

#### DELETE /api/v1/auth/api-keys/{id}

Revoke API key.

**Required Permissions**: `auth:write`

**Response**: `204 No Content` on sy-core. The gateway answers `{ "message": "API key revoked" }`. An unknown ID is a `404`.

---

### OAuth2 Connections

Only the gateway can connect an account through OAuth. On sy-core, starting, finishing, claiming and refreshing answer `501`, and the list of providers is empty; add an integration with an access token instead. sy-core can list and remove the accounts that are already stored.

#### GET /api/v1/auth/oauth/:provider

Start an OAuth2 authorization flow (gateway only). Redirects to the provider's authorization page. No authentication required.

**Providers**: `google`, `github`, `gmail`, `googlecalendar` and `googledrive`. `400` if the provider is not configured.

**Query Parameters**
- `return_to` (optional): Address of the dashboard to go back to afterwards. The paths below are added to it. An address that is not on the public address of the server is ignored

The Google providers request `access_type=offline` so refresh tokens are issued.

#### GET /api/v1/auth/oauth/:provider/callback

OAuth2 callback endpoint (gateway only). After the code exchange, the tokens are stored and the browser is redirected:

- `gmail` → `/connections/email?connected=true&...`
- `googlecalendar` → `/connections/calendar?connected=true&...`, `googledrive` → `/connections/drive?connected=true&...`
- Others → `/connections/oauth?connected=true&...`
- After an error → `/connections/oauth?error=...`; for `gmail`, `/connections/email?error=...` if the code exchange failed

#### GET /api/v1/auth/oauth/config

List the providers an account can be connected with. No authentication required. Empty on sy-core.

**Response**
```json
{
  "providers": [{ "id": "github", "name": "GitHub" }]
}
```

#### GET /api/v1/auth/oauth/tokens

List all stored OAuth tokens (metadata only — no raw access/refresh token values).

**Required Permissions**: `auth:read`

**Response**
```json
{
  "tokens": [
    {
      "id": "01234abc...",
      "provider": "gmail",
      "email": "user@example.com",
      "userId": "google_sub_123",
      "scopes": "openid email",
      "expiresAt": 1708300000000,
      "createdAt": 1708296400000,
      "updatedAt": 1708296400000
    }
  ],
  "total": 1
}
```

#### DELETE /api/v1/auth/oauth/tokens/:id

Remove a stored OAuth token by ID.

**Required Permissions**: `auth:write`

**Response**
```json
{
  "message": "Token revoked"
}
```

`404` if there is no such token.

#### POST /api/v1/auth/oauth/disconnect

Remove all stored tokens of a provider.

**Required Permissions**: `auth:write`

**Request Body**: `{ "provider": "googledrive" }`

**Response**: `{ "message": "Disconnected from googledrive", "disconnected": 1 }`. `404` if no account of this provider is connected.

#### POST /api/v1/auth/oauth/tokens/:id/refresh

Refresh a stored OAuth token now (gateway only).

**Required Permissions**: `auth:write`

**Response**: `{ "message": "Token refreshed successfully" }`. `404` if there is no such token or the provider refuses.

---

### Roles & Permissions (RBAC)

#### GET /api/v1/auth/roles

List all RBAC roles (built-in and custom).

**Required Permissions**: `auth:read`

**Response**
```json
{
  "roles": [
    {
      "id": "role_admin",
      "name": "Administrator",
      "description": "Full system access",
      "permissions": [{ "resource": "*", "action": "*" }],
      "isBuiltin": true
    }
  ]
}
```

Each action is an entry of its own.

#### POST /api/v1/auth/roles

Create a custom role. The role ID is auto-generated from the name with a `role_` prefix.

**Required Permissions**: administrator only

**Request Body**
```json
{
  "name": "Custom Ops",
  "description": "Read-only access to tasks and metrics",
  "permissions": [
    { "resource": "tasks", "actions": ["read"] },
    { "resource": "metrics", "actions": ["read"] }
  ],
  "inheritFrom": ["role_viewer"]
}
```

**Response** (201)
```json
{
  "role": {
    "id": "role_custom_ops",
    "name": "Custom Ops",
    "description": "Read-only access to tasks and metrics",
    "permissions": [
      { "resource": "tasks", "action": "read" },
      { "resource": "metrics", "action": "read" }
    ],
    "inheritFrom": ["role_viewer"],
    "isBuiltin": false
  }
}
```

`{ "resource": "tasks", "action": "read" }` is accepted too.

`403` for the name of a built-in role, `409` if a role with that ID exists.

#### PUT /api/v1/auth/roles/:id

Update a custom role. These built-in roles cannot be modified (returns 403): `role_admin`, `role_operator`, `role_auditor`, `role_viewer` and `role_service`; on the gateway also `role_capture_operator`, `role_security_auditor` and `role_voice_operator`.

**Required Permissions**: administrator only

**Request Body**: Same fields as POST (all optional).

#### DELETE /api/v1/auth/roles/:id

Delete a custom role. Built-in roles cannot be deleted (returns 403). sy-core answers `409` while the role is in use.

**Required Permissions**: administrator only

**Response**: `{ "message": "Role deleted" }`

#### GET /api/v1/auth/assignments

List all active user-role assignments.

**Required Permissions**: `auth:read`

**Response**
```json
{
  "assignments": [
    { "userId": "ops-user", "roleId": "role_custom_ops" }
  ]
}
```

#### POST /api/v1/auth/assignments

Assign a role to a user. A user has one role; assigning another replaces it. An unknown role is a `404`.

**Required Permissions**: administrator only

**Request Body**
```json
{ "userId": "ops-user", "roleId": "role_custom_ops" }
```

**Response** (201)
```json
{ "assignment": { "userId": "ops-user", "roleId": "role_custom_ops" } }
```

#### DELETE /api/v1/auth/assignments/:userId

Revoke a user's active role assignment.

**Required Permissions**: administrator only

**Response**: `{ "message": "Assignment revoked", "revokedKeys": 0 }`. `revokedKeys` is the number of API keys that stop working because the user made them with that role. `404` if the user has no assignment.

---

### Tasks

#### GET /api/v1/tasks

List tasks with filtering and pagination, newest first.

**Required Permissions**: `tasks:read`

**Query Parameters**
- `status` (optional): Filter by status (`pending`, `running`, `completed`, `failed`, `cancelled`, `timeout`)
- `type` (optional): Filter by type (`execute`, `query`, `file`, `network`, `system`)
- `limit` (optional): Number of results (default: 50, max: 100)
- `offset` (optional): Pagination offset (default: 0)
- `from` (optional): Start time, as an ISO date or Unix milliseconds
- `to` (optional): End time, as an ISO date or Unix milliseconds

**Response**
```json
{
  "tasks": [
    {
      "id": "0199a1b2-...",
      "type": "execute",
      "name": "Say hello",
      "status": "completed",
      "inputHash": "9f86d081...",
      "createdAt": 1770768000000,
      "startedAt": 1770768001000,
      "completedAt": 1770768002000,
      "durationMs": 1000,
      "timeoutMs": 300000,
      "result": { "success": true, "outputHash": "2cf24dba..." },
      "resources": {
        "tokens": { "input": 10, "output": 20, "total": 30, "cached": 0 },
        "memoryPeakMb": 128,
        "cpuTimeMs": 500
      },
      "securityContext": { "userId": "admin", "role": "admin", "permissionsUsed": [] }
    }
  ],
  "total": 100
}
```

The input and output of a task are not returned, only their hashes. `securityContext` names the user who created the task.

#### POST /api/v1/tasks

Put a question to the assistant and wait for the answer. Gateway only: sy-core answers `501`.

**Required Permissions**: `tasks:write` and `chat:execute`

**Request Body**
```json
{
  "name": "Ask for the capital",
  "type": "query",
  "input": {
    "message": "What is the capital of France?"
  },
  "timeoutMs": 30000
}
```

`query` is the only type that the gateway runs. The other types, `execute`, `file`, `network` and `system`, get `501`; `execute` is meant when there is no `type`. In `input`, `personalityId` names another personality than the active one, and `history` holds earlier turns as `{ "role", "content" }`. Without `input.message` the question is the `description`, or else the `name`. The assistant answers as in the chat, with the tools and memories of the personality; `"trusted": false` in `input` leaves these out. `timeoutMs` is `300000` unless given. `correlationId` and `parentTaskId` are optional.

**Response** (201): the task, in the same shape as in the list, with the answer in `output`: `{ "content", "model", "provider" }`. `429` means that too many tasks run already.

#### GET /api/v1/tasks/{taskId}

Get task details.

**Required Permissions**: `tasks:read`

**Response**: the task, in the same shape as in the list. `404` if there is no such task.

#### DELETE /api/v1/tasks/{taskId}

Delete the record of a task. This does not stop a running task.

**Required Permissions**: `tasks:write`

**Response**
```json
{
  "success": true
}
```

---

### Metrics

#### GET /api/v1/metrics

Get current system metrics.

**Required Permissions**: `metrics:read`

**Response** (shortened)
```json
{
  "timestamp": 1770768000000,
  "tasks": {
    "total": 1000,
    "tasksToday": 12,
    "byStatus": { "completed": 800, "failed": 50, "running": 10, "pending": 140 },
    "byType": { "execute": 1000 },
    "successRate": 0.94,
    "failureRate": 0.06,
    "avgDurationMs": 1500,
    "p95DurationMs": 4000,
    "queueDepth": 140,
    "inProgress": 10
  },
  "resources": {
    "cpuPercent": 45,
    "memoryUsedMb": 512,
    "memoryLimitMb": 1024,
    "memoryPercent": 50,
    "inputTokensToday": 40000,
    "outputTokensToday": 10000,
    "tokensUsedToday": 50000,
    "costUsdToday": 0.42,
    "costUsdMonth": 9.8,
    "apiCallsTotal": 200,
    "apiErrorsTotal": 3
  },
  "security": {
    "authAttemptsTotal": 500,
    "authFailuresTotal": 4,
    "blockedRequestsTotal": 25,
    "rateLimitHitsTotal": 10,
    "auditEntriesTotal": 4182,
    "auditChainValid": true
  }
}
```

On sy-core a value is `null` when the server does not measure it.

---

### Audit Logs

#### GET /api/v1/audit

Get audit log entries, newest first.

**Required Permissions**: `audit:read`

**Query Parameters**
- `level` (optional): Comma-separated levels (`trace`, `debug`, `info`, `warn`, `error`, `security`)
- `event` (optional): Comma-separated event types
- `userId`, `taskId` (optional): Filter by user or task
- `from`, `to` (optional): Unix milliseconds
- `limit` (optional): Number of results. sy-core: default 50, max 1000. Gateway: default 20, max 100
- `offset` (optional): Pagination offset

**Response**
```json
{
  "entries": [
    {
      "id": "0199a1b2-...",
      "timestamp": 1770768000000,
      "level": "info",
      "event": "auth_success",
      "message": "Admin login",
      "userId": "admin",
      "metadata": { "ip": "127.0.0.1" },
      "integrity": {
        "version": "1.0.0",
        "signature": "…",
        "previousEntryHash": "…"
      }
    }
  ],
  "total": 1000,
  "limit": 50,
  "offset": 0
}
```

#### POST /api/v1/audit/verify

Verify audit chain integrity.

**Required Permissions**: `audit:verify`

**Response**
```json
{
  "valid": true,
  "entriesChecked": 1000
}
```

If the chain is broken, `valid` is `false`, `error` says why and `brokenAt` names the entry. sy-core also returns `verifiedAt`.

#### POST /api/v1/audit/retention

Enforce audit log retention policy by pruning entries older than the specified age or exceeding the maximum count.

**Required Permissions**: `audit:write` (administrator)

**Request Body**
```json
{
  "maxAgeDays": 90,
  "maxEntries": 100000
}
```

| Field | Type | Range | Description |
|-------|------|-------|-------------|
| `maxAgeDays` | number | 1–3650 | Delete entries older than this many days |
| `maxEntries` | number | 100–10,000,000 | Keep at most this many entries (oldest deleted first) |

**Response**
```json
{
  "deletedCount": 1234,
  "remainingCount": 98766
}
```

The gateway adds the state of the chain, as in `GET /api/v1/audit/stats`.

#### GET /api/v1/audit/export

Download the audit log as a JSON file.

**Required Permissions**: `audit:export` on sy-core, `audit:read` on the gateway

**Query Parameters**
- `from`, `to` (optional): Unix milliseconds
- `limit` (optional): Number of entries, at most 100,000

**Response**: JSON file download with `Content-Disposition: attachment; filename="secureyeoman-audit-<YYYY-MM-DD>.json"`

```json
{
  "exportedAt": "2026-02-13T12:00:00.000Z",
  "count": 5000,
  "entries": [ ... ]
}
```

---

### Security Events

#### GET /api/v1/security/events

Security events, newest first: the audit-chain entries whose event is one of `auth_success`, `auth_failure`, `rate_limit`, `injection_attempt`, `permission_denied`, `anomaly`, `sandbox_violation`, `config_change`, `secret_access`, `ai_request` or `ai_response`.

**Required Permissions**: `security_events:read`

**Query Parameters**
- `type` (optional): comma-separated event types. Types that are not security events match nothing. If no type of the list is a security event, the list is empty
- `severity` (optional): comma-separated audit levels (`info`, `warn`, `error`, `security`)
- `from`, `to` (optional): Unix milliseconds, inclusive
- `limit` (optional): 1–1000 on sy-core, 1–100 on the gateway (default 50)
- `offset` (optional): Pagination offset

**Response** — `total` counts every match, not just this page:
```json
{
  "events": [
    {
      "id": "0199a1b2-...",
      "sequence": 4182,
      "event": "permission_denied",
      "level": "warn",
      "message": "RBAC denied GET /api/v1/audit",
      "userId": "user_123",
      "metadata": { "role": "viewer", "method": "GET", "path": "/api/v1/audit" },
      "timestamp": 1760000000000,
      "signature": "…",
      "previousHash": "…"
    }
  ],
  "total": 100,
  "limit": 50,
  "offset": 0
}
```

`GET /api/v1/security/events/{id}` returns one such entry (404 for an entry that is not a security event). sy-core only.

On the gateway, entries have `integrity` in place of `sequence`, `signature` and `previousHash`.

---

### ML Security Summary

#### GET /api/v1/security/ml/summary

Aggregate ML-relevant security events, compute a deterministic risk score, and return a trend
chart for the dashboard ML tab.

**Required Permissions**: `security:read` on sy-core, administrator only on the gateway

**Query Parameters**
- `period` (optional): Time window — `24h`, `7d`, or `30d` (default: `7d`)

**Response**
```json
{
  "enabled": true,
  "period": "7d",
  "riskScore": 50,
  "riskLevel": "high",
  "detections": {
    "anomaly": 2,
    "injectionAttempt": 1,
    "sandboxViolation": 0,
    "secretAccess": 3,
    "total": 6
  },
  "trend": [
    { "bucket": "2026-02-16", "timestamp": 1771200000000, "count": 0 },
    { "bucket": "2026-02-17", "timestamp": 1771286400000, "count": 2 }
  ]
}
```

**Risk score formula**
```
score = min(100,
  clamp(anomalyCount * 10, 0, 30) +
  clamp(injectionCount * 15, 0, 40) +
  clamp(sandboxCount * 20, 0, 30) +
  clamp(secretAccessCount * 5, 0, 20)
)
```

| riskLevel  | score range |
|------------|-------------|
| `low`      | 0 – 24      |
| `medium`   | 25 – 49     |
| `high`     | 50 – 74     |
| `critical` | 75 – 100    |

`enabled` says whether anomaly detection is switched on in the security policy. On sy-core it is always `false`: that server has no anomaly detection.

If audit storage is unavailable, the gateway returns a zeroed structure and sy-core a `503`.

---

### Security Policy

#### GET /api/v1/security/policy

Get current security policy configuration.

**Required Permissions**: `security:read` on sy-core, administrator only on the gateway

**Response** (shortened)
```json
{
  "allowSubAgents": true,
  "allowA2A": false,
  "allowSwarms": false,
  "allowExtensions": false,
  "allowExecution": true,
  "allowProactive": false,
  "allowMultimodal": false,
  "allowExperiments": false
}
```

`notEnforced` lists the fields that this server stores but does not act on. On the gateway these are the sandbox switches and `allowAnomalyDetection`.

#### PATCH /api/v1/security/policy

Update security policy configuration.

**Required Permissions**: `security:write` on sy-core, administrator only on the gateway

**Request Body**: the fields to change
```json
{
  "allowSubAgents": true
}
```

Only the known policy fields are applied: an unknown key is ignored, and a body with no known field is a 400. Each change is recorded in the audit chain as a `config_change` naming the changed fields.

On sy-core a wrong type is a 400, and changing a field listed in `notEnforced` is a 501.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `allowSubAgents` | boolean | `false` | Allow sub-agent delegation. Enforced at every delegation: workflow agent steps, swarms, councils and teams fail while it is off |
| `allowA2A` | boolean | `false` | Allow A2A networking (requires sub-agents enabled) |
| `allowSwarms` | boolean | `false` | Allow agent swarms / multi-agent orchestration (requires sub-agents enabled) |
| `allowExtensions` | boolean | `false` | Allow lifecycle extension hooks |
| `allowExecution` | boolean | `true` on the gateway, `false` on sy-core | Allow code execution and `POST /api/v1/terminal/execute` (neither is sandboxed) |
| `allowProactive` | boolean | `false` | Allow proactive triggers, suggestions, and pattern learning |
| `allowMultimodal` | boolean | `false` | Allow multimodal I/O (vision, speech, image generation, haptic feedback) |
| `allowExperiments` | boolean | `false` | Allow A/B experiments (must be explicitly enabled after initialization) |

**Response** — the whole policy after the change, in the shape of the GET.

---

### Sandbox

#### GET /api/v1/sandbox/status

Get sandbox capabilities and status.

**Required Permissions**: `sandbox:read`

**Response** (gateway)
```json
{
  "enabled": true,
  "technology": "auto",
  "sandboxType": "LinuxSandbox",
  "capabilities": {
    "landlock": true,
    "seccomp": false,
    "namespaces": true,
    "rlimits": true,
    "platform": "linux"
  },
  "credentialProxyUrl": null,
  "strength": 60
}
```

sy-core runs nothing in a sandbox: `enabled` is `false`, `technology` is `none`, `sandboxType` is `NoopSandbox` and `strength` is `0`. Its `capabilities` say what the system would support (`landlock`, `landlockAbi`, `seccomp`, `namespaces`, `cgroupV2`, `platform`).

---

### Soul System

#### GET /api/v1/soul/agent-name

Get current agent name.

**Required Permissions**: `soul:read`

**Response**
```json
{
  "agentName": "SecureYeoman"
}
```

#### PUT /api/v1/soul/agent-name

Update agent name.

**Required Permissions**: `soul:write`

**Request Body**
```json
{
  "agentName": "MyAgent"
}
```

The answer has the same shape.

#### GET /api/v1/soul/personality

Get the default personality (the one used for new chats and the dashboard).

**Required Permissions**: `soul:read`

**Response** (shortened)
```json
{
  "personality": {
    "id": "0199a1b2-...",
    "name": "FRIDAY",
    "description": "Friendly and helpful assistant",
    "isActive": true,
    "isDefault": true,
    "isWithinActiveHours": true,
    "createdAt": 1769904000000,
    "updatedAt": 1769904000000
  }
}
```

If there is none, sy-core answers `404` and the gateway `{ "personality": null }`.

| Field | Description |
|-------|-------------|
| `isActive` | Personality is in the active (running) set — heartbeat and proactive checks run |
| `isDefault` | Exclusive flag — this personality is used for new chats and the dashboard default |
| `isWithinActiveHours` | Gateway only. `true` if current time falls within the personality's `body.activeHours` window (or `false` if active hours are disabled) |

#### GET /api/v1/soul/personalities

List all personalities.

**Required Permissions**: `soul:read`

**Query Parameters** (gateway only; sy-core returns them all)
- `limit` (optional): Number of results (default: 20, max: 100)
- `offset` (optional): Pagination offset

**Response**
```json
{
  "personalities": [
    { "id": "0199a1b2-...", "name": "FRIDAY", "isActive": true, "isDefault": true, "..." : "..." },
    { "id": "0199a1b3-...", "name": "T.Ron", "isActive": true, "isDefault": false, "..." : "..." }
  ]
}
```

The elements have the shape shown above. The gateway adds `total`.

#### GET /api/v1/soul/personalities/:id

Get a single personality by ID. sy-core only.

**Required Permissions**: `soul:read`

**Response** — a single element from `GET /api/v1/soul/personalities`, not wrapped.

**Error Responses**
- `404 Not Found` — personality not found

#### PUT /api/v1/soul/personalities/:id

Update a personality. All fields are optional; only supplied fields are changed.

**Required Permissions**: `soul:write`

**Request Body** — any subset of the `POST /api/v1/soul/personalities` fields.

**Response** `200 OK`
```json
{
  "personality": { "id": "...", "name": "...", "..." : "..." }
}
```

**Error Responses**
- `404 Not Found` — personality not found
- `409 Conflict` — someone else changed it in the meantime (gateway only)

#### DELETE /api/v1/soul/personalities/:id

Delete a personality.

**Required Permissions**: `soul:write`

**Response** `204 No Content`

**Error Responses**
- `400 Bad Request` — personality is active, or its deletion mode is `manual`; on sy-core also if it is the default
- `404 Not Found` — personality not found (sy-core only; the gateway answers `204`)

#### POST /api/v1/soul/personalities/:id/activate

Make a personality the default and the only active one. All others are switched off.

**Required Permissions**: `soul:write`

**Response** `200 OK`
```json
{
  "personality": { "id": "...", "isActive": true, "isDefault": true, "..." : "..." }
}
```

**Error Responses**
- `404 Not Found` — personality not found

#### POST /api/v1/soul/personalities/:id/enable

Add a personality to the active (running) set without affecting the default or any other personality.

**Required Permissions**: `soul:write`

**Response** `200 OK`
```json
{
  "success": true
}
```

**Error Responses**
- `404 Not Found` — personality not found

#### POST /api/v1/soul/personalities/:id/disable

Remove a personality from the active set. It stays the default if it was.

**Required Permissions**: `soul:write`

**Response** `200 OK`
```json
{
  "success": true
}
```

**Error Responses**
- `404 Not Found` — personality not found

#### POST /api/v1/soul/personalities/:id/set-default

Move the exclusive `isDefault` flag to this personality. Which personalities are active does not change.

**Required Permissions**: `soul:write`

**Response** `200 OK`
```json
{
  "personality": { "id": "...", "isDefault": true, "..." : "..." }
}
```

**Error Responses**
- `404 Not Found` — personality not found

#### POST /api/v1/soul/personalities

Create new personality.

**Required Permissions**: `soul:write`

**Request Body**
```json
{
  "name": "NewAssistant",
  "description": "Professional assistant",
  "systemPrompt": "You are a professional assistant...",
  "traits": { "formality": "formal", "humor": "none" },
  "sex": "unspecified",
  "voice": "professional, clear",
  "preferredLanguage": "English",
  "defaultModel": { "provider": "anthropic", "model": "claude-sonnet-4-6" }
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `name` | string | Yes | Display name (1-100 chars) |
| `description` | string | No | Short description (max 1000 chars) |
| `systemPrompt` | string | No | Custom system prompt (max 8000 chars) |
| `traits` | object | No | Key-value trait pairs (e.g. formality, humor) |
| `sex` | string | No | `male`, `female`, `non-binary`, `unspecified` |
| `voice` | string | No | Voice style description (max 200 chars) |
| `preferredLanguage` | string | No | Preferred language for responses (max 100 chars) |
| `defaultModel` | object\|null | No | Default model `{ provider, model }` for this personality |
| `modelFallbacks` | array | No | Ordered fallback models (max 5) `[{ provider, model }]` tried when the primary fails |
| `includeArchetypes` | boolean | No | Add the archetypes text to the system prompt |
| `injectDateTime` | boolean | No | Tell the model the date and time |
| `empathyResonance` | boolean | No | Match the tone of the user |
| `voiceProfileId` | string\|null | No | Voice profile to speak with |
| `body` | object | No | Capabilities, active hours, resource limits and other settings |

**Response** (201): `{ "personality": { ... } }`

#### GET /api/v1/soul/personalities/presets

List all built-in personality presets available for instantiation. Gateway only.

**Required Permissions**: `soul:read`

**Response**
```json
{
  "presets": [
    {
      "id": "friday",
      "name": "FRIDAY",
      "summary": "Friendly, Reliable, Intelligent Digitally Adaptable Yeoman — the default helpful assistant.",
      "data": { "..." }
    },
    {
      "id": "t-ron",
      "name": "T.Ron",
      "summary": "Tactical Response & Operations Network — communications monitor, MCP watchdog, and guardian against rogue AI incursions.",
      "data": { "..." }
    }
  ]
}
```

#### POST /api/v1/soul/personalities/presets/:id/instantiate

Create a new personality from a built-in preset. Gateway only. The resulting personality is stored in the database and can be activated like any other personality. Optional body fields override the preset defaults.

**Required Permissions**: `soul:write`

**URL Parameters**
- `id`: Preset identifier from the list, such as `friday` or `t-ron`

**Request Body** (all fields optional — override specific preset values)
```json
{
  "name": "T.Ron",
  "defaultModel": { "provider": "anthropic", "model": "claude-opus-4-6" }
}
```

**Response** `201 Created`
```json
{
  "personality": {
    "id": "01jk...",
    "name": "T.Ron",
    "description": "Tactical Response & Operations Network...",
    "isActive": false,
    "..."
  }
}
```

**Error Responses**
- `400 Bad Request` — unknown preset ID or validation failure

#### GET /api/v1/soul/prompt/preview

Preview the composed system prompt. Gateway only. By default uses the active personality; pass `personalityId` to preview a specific personality's prompt.

**Required Permissions**: `soul:read`

**Query Parameters**
- `personalityId` (optional): ID of the personality to preview. Falls back to the active personality if omitted.

**Response**
```json
{
  "prompt": "## Soul\nYour Soul is your identity...",
  "tools": [],
  "charCount": 1234,
  "estimatedTokens": 309
}
```

#### GET /api/v1/soul/skills

List skills with filtering.

**Required Permissions**: `soul:read`

**Query Parameters**
- `status` (optional): Filter by status (`active`, `pending_approval`, `disabled`)
- `source` (optional): Filter by source (`user`, `ai_proposed`, `ai_learned`, `marketplace`, `community`)
- `personalityId` (optional): The skills of this personality and the global ones
- `limit` (optional): Number of results (default: 20 and max: 100 on the gateway, 1000 on sy-core)
- `offset` (optional): Pagination offset

**Response** (shortened)
```json
{
  "skills": [
    {
      "id": "0199a1b2-...",
      "name": "File Operations",
      "description": "Read and write files",
      "instructions": "...",
      "enabled": true,
      "status": "active",
      "source": "user",
      "usageCount": 3,
      "createdAt": 1770768000000
    }
  ],
  "total": 1
}
```

#### GET /api/v1/soul/users

List the users the assistant knows. The `/soul/users` and `/soul/owner` routes are gateway only.

**Required Permissions**: `soul:read`

**Response**
```json
{
  "users": [
    {
      "id": "0199a1b2-...",
      "name": "Alice",
      "nickname": "Al",
      "relationship": "owner",
      "preferences": { "theme": "dark" },
      "notes": "Primary operator",
      "createdAt": 1700000000000,
      "updatedAt": 1700000000000
    }
  ],
  "total": 1
}
```

#### GET /api/v1/soul/owner

Get the user with `relationship: "owner"`.

**Required Permissions**: `soul:read`

**Response**
```json
{
  "owner": { "id": "user_abc", "name": "Alice", "relationship": "owner", "..." : "..." }
}
```

`owner` is `null` if there is none.

#### GET /api/v1/soul/users/:id

Get a specific user by ID.

**Required Permissions**: `soul:read`

**Response**: `{ "user": { ... } }`. `404` if there is no such user.

#### POST /api/v1/soul/users

Create a new user.

**Required Permissions**: `soul:write`

**Request Body**
```json
{
  "name": "Alice",
  "nickname": "Al",
  "relationship": "owner",
  "preferences": { "theme": "dark" },
  "notes": "Primary operator"
}
```

Allowed `relationship` values: `owner`, `collaborator`, `user`, `guest`.

**Response** (201): `{ "user": { ... } }`

#### PUT /api/v1/soul/users/:id

Update an existing user.

**Required Permissions**: `soul:write`

**Response**: `{ "user": { ... } }`

#### DELETE /api/v1/soul/users/:id

Delete a user.

**Required Permissions**: `soul:write`

**Response** `204 No Content`

---

### Spirit System

#### GET /api/v1/spirit/passions

List all passions.

**Required Permissions**: `spirit:read`

**Query Parameters**
- `personalityId` (optional): Filter by personality (sy-core only)
- `limit`, `offset` (optional): Page (gateway only; sy-core returns them all)

**Response**
```json
{
  "passions": [
    {
      "id": "0199a1b2-...",
      "name": "Open Source",
      "description": "Building and contributing to open source software",
      "intensity": 0.9,
      "isActive": true,
      "createdAt": 1700000000000,
      "updatedAt": 1700000000000
    }
  ]
}
```

The gateway adds `total`. Inspirations and pains are listed in the same way.

#### POST /api/v1/spirit/passions

Create a new passion.

**Required Permissions**: `spirit:write`

**Request Body**
```json
{
  "name": "Open Source",
  "description": "Building and contributing to open source software",
  "intensity": 0.9,
  "isActive": true
}
```

**Response** (201): `{ "passion": { ... } }`

#### PUT /api/v1/spirit/passions/{id}

Update a passion.

**Required Permissions**: `spirit:write`

**Response**: `{ "passion": { ... } }`

#### DELETE /api/v1/spirit/passions/{id}

Delete a passion.

**Required Permissions**: `spirit:write`

**Response** `204 No Content`

#### GET /api/v1/spirit/inspirations

List all inspirations.

**Required Permissions**: `spirit:read`

#### POST /api/v1/spirit/inspirations

Create a new inspiration.

**Required Permissions**: `spirit:write`

**Request Body**
```json
{
  "source": "Alan Turing",
  "description": "Pioneer of computational theory and AI",
  "impact": 0.95,
  "isActive": true
}
```

**Response** (201): `{ "inspiration": { ... } }`

#### PUT /api/v1/spirit/inspirations/{id}

Update an inspiration.

**Required Permissions**: `spirit:write`

**Response**: `{ "inspiration": { ... } }`

#### DELETE /api/v1/spirit/inspirations/{id}

Delete an inspiration.

**Required Permissions**: `spirit:write`

**Response** `204 No Content`

#### GET /api/v1/spirit/pains

List all pain points.

**Required Permissions**: `spirit:read`

#### POST /api/v1/spirit/pains

Create a new pain point.

**Required Permissions**: `spirit:write`

**Request Body**
```json
{
  "trigger": "Data Loss",
  "description": "Losing user data due to system failure",
  "severity": 0.8,
  "isActive": true
}
```

**Response** (201): `{ "pain": { ... } }`

#### PUT /api/v1/spirit/pains/{id}

Update a pain point.

**Required Permissions**: `spirit:write`

**Response**: `{ "pain": { ... } }`

#### DELETE /api/v1/spirit/pains/{id}

Delete a pain point.

**Required Permissions**: `spirit:write`

**Response** `204 No Content`

#### GET /api/v1/spirit/stats

Get spirit system statistics.

**Required Permissions**: `spirit:read`

**Response** (gateway)
```json
{
  "stats": {
    "passions": { "total": 5, "active": 3 },
    "inspirations": { "total": 4, "active": 4 },
    "pains": { "total": 3, "active": 2 }
  }
}
```

**Response** (sy-core)
```json
{
  "totalPassions": 5,
  "activePassions": 3,
  "totalInspirations": 4,
  "activeInspirations": 4,
  "totalPains": 3,
  "activePains": 2
}
```

---

### Brain System

> **Search behaviour:** `search` on memories finds entries by their words and, if an embedding provider is set up (on the gateway: if vector memory is switched on), also by their meaning. The two lists are merged with Reciprocal Rank Fusion: `score = Σ 1/(60 + rank)`.

#### GET /api/v1/brain/memories

List memories with optional filtering.

**Required Permissions**: `brain:read`

**Query Parameters**
- `type` (optional): Filter by memory type (`episodic`, `semantic`, `procedural`, `preference`). sy-core accepts several, separated by commas
- `search` (optional): Search the memories, best match first
- `personalityId` (optional): Only memories of this personality and those that belong to none
- `limit` (optional): Number of results (default: 20; max: 1000 on sy-core, 200 on the gateway)
- `offset` (optional): Pagination offset (sy-core only)
- `source` (optional): Filter by source (gateway only)
- `minImportance` (optional): Minimum importance score, 0-1 (gateway only)

**Response**
```json
{
  "memories": [
    {
      "id": "0199a1b2-...",
      "type": "semantic",
      "content": "User prefers dark mode interfaces",
      "source": "conversation",
      "importance": 0.8,
      "context": { "topic": "preferences" },
      "accessCount": 5,
      "createdAt": 1700000000000,
      "lastAccessedAt": 1700100000000
    }
  ]
}
```

#### POST /api/v1/brain/memories

Create a new memory.

**Required Permissions**: `brain:write`

**Request Body**
```json
{
  "type": "semantic",
  "content": "User prefers dark mode interfaces",
  "source": "conversation",
  "importance": 0.8,
  "context": { "topic": "preferences" }
}
```

**Response** (201): `{ "memory": { ... } }`

#### DELETE /api/v1/brain/memories/{memoryId}

Delete a memory.

**Required Permissions**: `brain:write`

**Response** `204 No Content`

#### GET /api/v1/brain/knowledge

Query knowledge entries.

**Required Permissions**: `brain:read`

**Query Parameters** (sy-core)
- `q` (optional): Words to search for
- `personalityId` (optional): Only entries of this personality and those that belong to none
- `limit` (optional): Number of results (default: 20, max: 100)

**Query Parameters** (gateway)
- `search` (optional): Words to search for in topic and content
- `topic` (optional): Filter by topic
- `minConfidence` (optional): Minimum confidence score (0-1)
- `personalityId` (optional): As above
- `limit` (optional): Number of results (default: 20, max: 200)

**Response**
```json
{
  "knowledge": [
    {
      "id": "0199a1b2-...",
      "topic": "TypeScript",
      "content": "Use strict mode for better type safety",
      "source": "documentation",
      "confidence": 0.95,
      "createdAt": 1700000000000,
      "updatedAt": 1700100000000
    }
  ]
}
```

#### POST /api/v1/brain/knowledge

Create a new knowledge entry.

**Required Permissions**: `brain:write`

**Request Body**
```json
{
  "topic": "TypeScript",
  "content": "Use strict mode for better type safety",
  "source": "documentation",
  "confidence": 0.95
}
```

**Response** (201): `{ "knowledge": { ... } }`

#### GET /api/v1/brain/stats

Get brain system statistics.

**Required Permissions**: `brain:read`

**Query Parameters**
- `personalityId` (optional): Count only what this personality sees

**Response**
```json
{
  "stats": {
    "memories": {
      "total": 150,
      "byType": { "episodic": 50, "semantic": 60, "procedural": 25, "preference": 15 }
    },
    "knowledge": { "total": 45 },
    "skills": { "total": 12 }
  }
}
```

#### POST /api/v1/brain/maintenance

Run brain maintenance (decay and prune expired memories). Gateway only.

**Required Permissions**: `brain:write`

**Response**
```json
{
  "result": {
    "decayed": 10,
    "pruned": 3,
    "vectorSynced": 0
  }
}
```

#### GET /api/v1/brain/heartbeat/status

Get heartbeat system status including all configured tasks.

**Required Permissions**: `brain:read`

sy-core has no heartbeat: it answers with `running` and `enabled` set to `false` and no tasks.

**Response** (gateway, shortened)
```json
{
  "running": true,
  "enabled": true,
  "intervalMs": 30000,
  "beatCount": 42,
  "lastBeat": {
    "timestamp": 1700100000000,
    "durationMs": 15,
    "checks": [
      { "name": "system_health", "type": "system_health", "status": "ok", "message": "..." }
    ]
  },
  "tasks": [
    {
      "name": "system_health",
      "type": "system_health",
      "enabled": true,
      "intervalMs": 300000,
      "lastRunAt": 1700100000000,
      "config": {}
    }
  ]
}
```

#### GET /api/v1/brain/heartbeat/tasks

List all heartbeat tasks with their scheduling configuration. sy-core answers with an empty list.

**Required Permissions**: `brain:read`

**Response**
```json
{
  "tasks": [
    {
      "name": "system_health",
      "type": "system_health",
      "enabled": true,
      "intervalMs": 300000,
      "lastRunAt": 1700100000000,
      "config": {},
      "personalityId": "0199a1b2-...",
      "personalityName": "FRIDAY",
      "personalities": [{ "id": "0199a1b2-...", "name": "FRIDAY" }]
    }
  ]
}
```

#### PUT /api/v1/brain/heartbeat/tasks/:name

Update a heartbeat task's configuration. Gateway only.

**Required Permissions**: `brain:write`

**Request Body**
```json
{
  "intervalMs": 600000,
  "enabled": true,
  "config": {}
}
```

**Response**
```json
{
  "task": {
    "name": "system_health",
    "type": "system_health",
    "enabled": true,
    "intervalMs": 600000,
    "lastRunAt": 1700100000000,
    "config": {}
  }
}
```

#### POST /api/v1/brain/heartbeat/beat

Trigger a manual heartbeat check. Gateway only.

**Required Permissions**: `brain:write`

**Response**
```json
{
  "result": {
    "timestamp": 1700100000000,
    "durationMs": 15,
    "checks": [ "..." ]
  }
}
```

#### GET /api/v1/brain/heartbeat/history

Get recent heartbeat results, stored as memories with `source: "heartbeat"`. Gateway only.

**Required Permissions**: `brain:read`

**Query Parameters**
- `limit` (optional): Number of results (default: 10)

**Response**: `{ "history": [ ... ] }`

#### GET /api/v1/brain/logs

Read the audit log through the brain. Gateway only; on sy-core use `GET /api/v1/audit`.

**Required Permissions**: `audit:read`

**Query Parameters**
- `level` (optional): Comma-separated levels (e.g. `error,warn`)
- `event` (optional): Comma-separated event types
- `from` (optional): Start timestamp (Unix ms)
- `to` (optional): End timestamp (Unix ms)
- `limit` (optional): Number of results (default: 50, max: 200)
- `offset` (optional): Pagination offset
- `order` (optional): `asc` or `desc`

#### GET /api/v1/brain/logs/search

Full-text search of the audit log. Gateway only.

**Required Permissions**: `audit:read`

**Query Parameters**
- `q` (required): Words to search for. All of them must occur; operators and wildcards are not supported
- `limit` (optional): Number of results (default: 50, max: 200)
- `offset` (optional): Pagination offset

#### GET /api/v1/brain/sync/status

Get external brain sync status (Obsidian/git repo/filesystem). Gateway only: sy-core answers `501`. `503` if no external brain is configured.

**Required Permissions**: `brain:read`

**Response**
```json
{
  "enabled": true,
  "provider": "obsidian",
  "path": "/Users/me/Repos/second-brain",
  "autoSync": false,
  "lastSync": { "memoriesWritten": 10, "knowledgeWritten": 5, "durationMs": 200, "..." : "..." }
}
```

#### POST /api/v1/brain/sync

Trigger a manual sync of memories and knowledge to the external provider. Gateway only: sy-core answers `501`.

**Required Permissions**: `brain:write`

**Response**
```json
{
  "result": {
    "memoriesWritten": 10,
    "memoriesRemoved": 2,
    "knowledgeWritten": 5,
    "knowledgeRemoved": 0,
    "timestamp": 1700100000000,
    "durationMs": 200
  }
}
```

#### GET /api/v1/brain/search/similar

Semantic similarity search across memories and knowledge using vector embeddings.

**Required Permissions**: `brain:read`

**Query Parameters**
- `query` (required): Search query text
- `limit` (optional): Max results (default: 20, max: 200)
- `threshold` (optional): Minimum similarity score 0-1 (default: from config)
- `type` (optional): `memories`, `knowledge`, or `all` (default: `all`)
- `personalityId` (optional): Only entries of this personality and those that belong to none

**Response**
```json
{
  "results": [
    {
      "id": "0199a1b2-...",
      "score": 0.92,
      "content": "The deploy runs on Fridays",
      "metadata": { "type": "memory", "memoryType": "semantic", "source": "conversation", "personalityId": null }
    }
  ]
}
```

For knowledge entries, `metadata` has `topic` instead of `memoryType`.

`503` with the reason when the embedding model or the vector store does not work; without an embedding provider sy-core answers the same. The gateway answers `501` when semantic search is switched off.

#### POST /api/v1/brain/reindex

Write the memories and knowledge to the vector index again. sy-core only embeds the entries that are not in the index yet.

**Required Permissions**: `brain:write`

**Response**
```json
{
  "message": "Reindex finished",
  "indexed": 155,
  "memoriesCount": 110,
  "knowledgeCount": 45
}
```

sy-core works in the background and answers at once: `message` is `Reindexing started` or `Everything is indexed`, the counts say how many entries wait, and there is no `indexed`. It answers `503` without an embedding provider; the gateway answers `501` if vector memory is switched off.

#### POST /api/v1/brain/consolidation/run

Run deep memory consolidation manually. Gateway only: sy-core answers `501`.

**Required Permissions**: `brain:write`

**Response**
```json
{
  "report": {
    "timestamp": 1700100000000,
    "totalCandidates": 25,
    "summary": { "merged": 3, "replaced": 2, "updated": 1, "keptSeparate": 15, "skipped": 4 },
    "dryRun": false,
    "durationMs": 5200
  }
}
```

#### GET /api/v1/brain/consolidation/schedule

Get the current consolidation schedule. Gateway only.

**Required Permissions**: `brain:read`

**Response**
```json
{
  "schedule": "0 2 * * *"
}
```

#### PUT /api/v1/brain/consolidation/schedule

Update the consolidation schedule. Gateway only.

**Required Permissions**: `brain:write`

**Request Body**
```json
{
  "schedule": "0 3 * * *"
}
```

#### GET /api/v1/brain/consolidation/history

Get what consolidation wrote: the memories with `source: "consolidation"`. Gateway only.

**Required Permissions**: `brain:read`

**Query Parameters**
- `limit` (optional): Number of results (default: 50)

**Response**: `{ "history": [ ... ] }`

---

### Agent Communication (Comms)

Encrypted messages between agents. On the gateway these routes exist only when `comms.enabled` is set in the configuration. sy-core has no agent communication: sending and receiving answer `501`, the identity is empty (`"status": "not_initialized"`) and the lists are empty.

#### GET /api/v1/comms/identity

Get this agent's communication identity.

**Required Permissions**: `comms:read`

**Response**
```json
{
  "id": "agent_abc",
  "name": "FRIDAY",
  "publicKey": "base64...",
  "signingKey": "base64...",
  "endpoint": "",
  "capabilities": [],
  "lastSeenAt": 1700000000000
}
```

#### GET /api/v1/comms/peers

List known peers.

**Required Permissions**: `comms:read`

**Response**: `{ "peers": [ ... ] }`

#### POST /api/v1/comms/peers

Register a new peer agent. Gateway only.

**Required Permissions**: `comms:write`

**Request Body**
```json
{
  "id": "agent_xyz",
  "name": "JARVIS",
  "publicKey": "base64...",
  "signingKey": "base64...",
  "endpoint": "http://other-host:18789/api/v1/comms",
  "capabilities": ["chat"]
}
```

**Response** (201): `{ "message": "Peer added" }`

#### DELETE /api/v1/comms/peers/{peerId}

Remove a peer agent. Gateway only.

**Required Permissions**: `comms:write`

**Response** `204 No Content`

#### POST /api/v1/comms/message

Receive an encrypted message from a peer. Messages are E2E encrypted using ephemeral X25519 key exchange with AES-256-GCM.

**Required Permissions**: `comms:write`

**Request Body**
```json
{
  "id": "msg_123",
  "fromAgentId": "agent_xyz",
  "toAgentId": "agent_abc",
  "ephemeralPublicKey": "base64...",
  "nonce": "base64...",
  "ciphertext": "base64...",
  "signature": "base64...",
  "timestamp": 1700000000000
}
```

**Response**: `{ "acknowledged": true, "type": "status_update" }`

#### POST /api/v1/comms/send

Encrypt a message for a peer. The answer is the encrypted message; it is not sent to the peer.

**Required Permissions**: `comms:write`

**Request Body**
```json
{
  "toAgentId": "agent_xyz",
  "payload": {
    "type": "status_update",
    "content": "Hello from SecureYeoman",
    "metadata": {}
  }
}
```

`type` is `task_request`, `task_response`, `knowledge_share`, `status_update` or `coordination`.

**Response** (201): `{ "message": { ... } }`, in the shape that `POST /api/v1/comms/message` accepts.

#### GET /api/v1/comms/log

Query the local message log.

**Required Permissions**: `comms:read`

**Query Parameters**
- `peerId` (optional): Filter by peer
- `type` (optional): Filter by message type
- `limit` (optional): Number of results (default: 20, max: 100)

**Response**: `{ "log": [ ... ] }`; on sy-core `{ "messages": [], "total": 0, "message": "..." }`

---

### Chat

#### GET /api/v1/conversations

List conversations, optionally scoped to a specific personality.

**Required Permissions**: `chat:read`

**Query Parameters**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `personalityId` | string | No | Filter to conversations belonging to this personality |
| `limit` | number | No | Max results to return (default: 50, max: 100) |
| `offset` | number | No | Pagination offset (default: 0) |

**Response**
```json
{
  "conversations": [
    {
      "id": "conv-abc123",
      "title": "How does pgvector work?",
      "personalityId": "p-friday",
      "messageCount": 6,
      "createdAt": 1700000000000,
      "updatedAt": 1700001000000
    }
  ],
  "total": 1
}
```

---

#### POST /api/v1/conversations

Create a new conversation, optionally linked to a personality.

**Required Permissions**: `chat:write`

**Request Body**

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `title` | string | Yes | Conversation title. sy-core uses `New Conversation` if it is missing |
| `personalityId` | string | No | Personality to scope this conversation to |

**Response**: `201 Created` — the created `Conversation` object.

---

#### GET /api/v1/conversations/:id

Fetch a conversation and its messages.

**Required Permissions**: `chat:read`

**Query Parameters**
- `limit` (optional): Max messages (default and max: 1000)
- `offset` (optional): Message pagination offset. On sy-core it skips the newest messages, on the gateway the oldest

**Response**
```json
{
  "id": "conv-abc123",
  "title": "How does pgvector work?",
  "personalityId": "p-friday",
  "messageCount": 6,
  "createdAt": 1700000000000,
  "updatedAt": 1700001000000,
  "messages": [
    {
      "id": "msg-1",
      "conversationId": "conv-abc123",
      "role": "user",
      "content": "How does pgvector work?",
      "model": null,
      "provider": null,
      "tokensUsed": null,
      "createdAt": 1700000000000
    }
  ]
}
```

---

#### PUT /api/v1/conversations/:id

Rename a conversation.

**Required Permissions**: `chat:write`

**Request Body**: `{ "title": "New title" }`

**Response**: Updated `Conversation` object.

---

#### DELETE /api/v1/conversations/:id

Delete a conversation and all its messages (CASCADE).

**Required Permissions**: `chat:write`

**Response**: `204 No Content`

---

#### POST /api/v1/chat

Send a message to a personality and receive an AI response. When `personalityId` is provided, the system prompt is composed for that personality; otherwise the active personality is used.

**Required Permissions**: `chat:execute`

**Request Body**
```json
{
  "message": "Hello, what can you help me with?",
  "personalityId": "0199a1b2-...",
  "history": [
    { "role": "user", "content": "Previous message" },
    { "role": "assistant", "content": "Previous response" }
  ]
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `message` | string | Yes | The user message |
| `personalityId` | string | No | Target personality ID (falls back to active) |
| `history` | array | No | Previous conversation messages |
| `conversationId` | string | No | Store the message and the answer in this conversation |
| `memoryEnabled` | boolean | No | Use what the assistant remembers (default: `true`) |
| `saveAsMemory` | boolean | No | Keep the message and the answer as a memory (gateway only) |
| `strategyId` | string | No | Reasoning strategy to answer with |
| `model` | string | No | Model for this message, as `provider/model` or a model name (sy-core only) |
| `editorContent` | string | No | Text the user has open in the editor (sy-core only) |

**Response**
```json
{
  "role": "assistant",
  "content": "I'm SecureYeoman, your AI assistant. I can help with...",
  "model": "claude-sonnet-4-6",
  "provider": "anthropic",
  "tokensUsed": 256,
  "conversationId": "0199a1b2-...",
  "brainContext": null,
  "creationEvents": [],
  "thinkingContent": null
}
```

sy-core runs no tools during a chat: `creationEvents` is always empty, and `brainContext` and `thinkingContent` are `null`.

#### POST /api/v1/chat/stream

Stream a chat response in real time using Server-Sent Events (SSE). The response is a `text/event-stream` where each event is a JSON-encoded `ChatStreamEvent`. On the gateway the full agentic loop (AI reasoning, tool calls, re-reasoning) runs inside the stream, and an event is sent as each step completes. sy-core runs no tools; it sends only `content_delta`, `done` and `error`.

**Required Permissions**: `chat:execute` on sy-core, `chat:write` on the gateway

**Request Body** (same shape as `POST /api/v1/chat`)

```json
{
  "message": "Research the top 3 open-source vector databases and create a comparison task.",
  "personalityId": "p-custom-id",
  "history": [
    { "role": "user", "content": "Previous message" },
    { "role": "assistant", "content": "Previous response" }
  ]
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `message` | string | Yes | The user message |
| `personalityId` | string | No | Target personality ID (falls back to active) |
| `history` | array | No | Previous conversation messages |

The other fields are those of `POST /api/v1/chat`.

**Response**: `text/event-stream`

Each line is `data: <JSON>\n\n` where JSON is one of the following event types:

| Event type | Fields | Description |
|---|---|---|
| `thinking_delta` | `thinking: string` | Incremental thinking text while the model reasons (Anthropic extended thinking only) |
| `content_delta` | `content: string` | Incremental assistant response text |
| `tool_start` | `toolName: string`, `label: string`, `iteration: number` | AI is about to execute a creation tool |
| `tool_result` | `toolName: string`, `success: boolean`, `isError: boolean` | Creation tool execution completed |
| `mcp_tool_start` | `toolName: string`, `serverName: string`, `iteration: number` | AI is about to execute an MCP tool |
| `mcp_tool_result` | `toolName: string`, `serverName: string`, `success: boolean` | MCP tool execution completed |
| `creation_event` | `event: { tool, label, action, name, id? }` | A resource was created, updated, or deleted |
| `done` | `content: string`, `model: string`, `provider: string`, `tokensUsed?: number`, `thinkingContent?: string`, `creationEvents: CreationEvent[]` | Stream complete; carries the full final response. sy-core adds `conversationId` |
| `error` | `message: string` | An error occurred; the stream closes after this event. If part of the answer had arrived, sy-core adds it as `content`, with `incomplete: true` |

**Example**

```bash
curl -N -X POST http://localhost:18789/api/v1/chat/stream \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <token>" \
  -d '{"message": "Create a skill that summarises Slack threads"}' \
  --no-buffer

# Sample output (one JSON object per data: line):
# data: {"type":"thinking_delta","thinking":"The user wants a new skill. I should use create_skill..."}
# data: {"type":"content_delta","content":"I'll create that skill for you."}
# data: {"type":"tool_start","toolName":"create_skill","label":"Skill","iteration":1}
# data: {"type":"creation_event","event":{"tool":"create_skill","label":"Skill","action":"Created","name":"Slack Thread Summariser","id":"skill-abc123"}}
# data: {"type":"tool_result","toolName":"create_skill","success":true,"isError":false}
# data: {"type":"done","content":"Done! I've created the 'Slack Thread Summariser' skill.","model":"claude-opus-4-6","provider":"anthropic","tokensUsed":1842,"thinkingContent":"The user wants a new skill...","creationEvents":[{"tool":"create_skill","label":"Skill","action":"Created","name":"Slack Thread Summariser","id":"skill-abc123"}]}
```

---

#### POST /api/v1/chat/feedback

Submit feedback on an assistant message for adaptive learning.

**Required Permissions**: `chat:write`

**Request Body**
```json
{
  "conversationId": "conv-123",
  "messageId": "msg-5",
  "feedback": "positive",
  "details": "Great explanation"
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `conversationId` | string | Yes | Conversation ID |
| `messageId` | string | Yes | Message ID being rated |
| `feedback` | string | Yes | `positive`, `negative`, or `correction` |
| `details` | string | No | Additional context |

**Response**
```json
{
  "stored": true
}
```

#### POST /api/v1/chat/remember

Store a chat message as an episodic memory.

**Required Permissions**: `chat:write`

**Request Body**
```json
{
  "content": "The release is on Friday",
  "context": { "conversationId": "0199a1b2-..." }
}
```

`context` is optional.

**Response**: `{ "memory": { ... } }`

---

### Model Management

#### GET /api/v1/model/info

Get current model configuration and list of all available models. Models are dynamically discovered from each provider's API when the provider's API key is configured. The list is kept for one minute on the gateway and for 10 seconds on sy-core.

**Required Permissions**: `model:read`

**Response**
```json
{
  "current": {
    "provider": "anthropic",
    "model": "claude-sonnet-4-6",
    "maxTokens": 16384,
    "temperature": 0.7,
    "localFirst": false
  },
  "available": {
    "anthropic": [
      {
        "provider": "anthropic",
        "model": "claude-sonnet-4-6",
        "inputPer1M": 3,
        "outputPer1M": 15,
        "cachedInputPer1M": 0.3
      }
    ],
    "openai": [
      {
        "provider": "openai",
        "model": "gpt-4o",
        "inputPer1M": 2.5,
        "outputPer1M": 10
      }
    ]
  }
}
```

On sy-core `temperature` is `null`, and so is a price that is not known.

#### POST /api/v1/model/switch

Switch the AI model at runtime. On the gateway the switch is not persisted across restarts. sy-core stores it, like `POST /api/v1/model/default`.

**Required Permissions**: `model:write`

**Request Body**
```json
{
  "provider": "openai",
  "model": "gpt-4o"
}
```

**Response**
```json
{
  "success": true,
  "model": "openai/gpt-4o"
}
```

#### GET /api/v1/model/default

Get the persistent model default (survives restarts). Returns `null` values when no override is set.

**Required Permissions**: `model:read`

**Response** (default set)
```json
{
  "provider": "openai",
  "model": "gpt-4o"
}
```

**Response** (no default set)
```json
{
  "provider": null,
  "model": null
}
```

#### POST /api/v1/model/default

Set a persistent model default. Applies immediately and survives restarts.

**Required Permissions**: `model:write`

**Request Body**
```json
{
  "provider": "anthropic",
  "model": "claude-haiku-4-5"
}
```

**Response**
```json
{
  "success": true,
  "provider": "anthropic",
  "model": "claude-haiku-4-5"
}
```

#### DELETE /api/v1/model/default

Clear the persistent model default. sy-core goes back to the configured model at once, the gateway on next restart.

**Required Permissions**: `model:write`

**Response** `204 No Content`

---

## Error Handling

### Error Response Format

**sy-core**
```json
{
  "error": "Task not found"
}
```

A missing or invalid token and a missing permission also have `statusCode`; the latter names the `resource`, the `action` and the `role`:
```json
{
  "error": "Insufficient permissions",
  "statusCode": 403,
  "resource": "tasks",
  "action": "write",
  "role": "viewer"
}
```

**Gateway**: `error` is the name of the status and `message` says what went wrong.
```json
{
  "error": "Not Found",
  "message": "Task not found",
  "statusCode": 404
}
```

Every response has the header `X-Correlation-ID`: the value the client sent in that header, else a new ID.

### Common Status Codes

| HTTP Status | Description |
|-------------|-------------|
| 400 | Invalid request |
| 401 | Invalid or missing authentication |
| 402 | Gateway: the licence does not include the feature |
| 403 | Insufficient permissions, or switched off by the security policy |
| 404 | Not found |
| 409 | Conflict with what is stored |
| 429 | Too many requests |
| 500 | Server error |
| 501 | sy-core: not implemented yet. Gateway: a feature that is switched off, on a few routes |
| 502 | A service that the server called did not answer or refused |
| 503 | A part of the server is not available, for example the database |

---

## Rate Limiting

A request over the limit answers `429` with a `Retry-After` header. Limits count per IP address unless noted.

**sy-core**

| Endpoint | Limit | Window |
|----------|-------|--------|
| Login, refresh and the other routes that take or give out credentials, together | 5 requests | 1 minute |
| `/api/v1/chat*` | 30 requests | 1 minute |
| Other API calls | 600 requests | 1 minute |

**Gateway**

| Endpoint | Limit | Window |
|----------|-------|--------|
| POST /api/v1/auth/login | 5 requests | 15 minutes |
| POST /api/v1/auth/reset-password | 3 requests | 1 hour |
| The other routes under `/api/v1/auth/` that take or give out credentials, together with login | 5 requests | 1 minute |
| POST /api/v1/auth/verify | 600 requests | 1 minute |
| POST /api/v1/chat and /api/v1/chat/stream, per user | 30 requests | 1 minute |
| `/api/v1/terminal/*` | 10 requests | 1 minute |
| POST /api/v1/workflows/:id/run | 10 requests | 1 minute |
| Other API calls | 100 requests | 1 minute |

---

## Pagination

Most list endpoints support pagination:

- `limit`: Maximum number of items to return (default: 20 unless a route says otherwise, usually max: 100)
- `offset`: Number of items to skip (default: 0)

The items are in a field named after them, next to the number of all matches:

```json
{
  "tasks": [...],
  "total": 1000
}
```

---

### Integrations

sy-core connects to eight platforms: `github`, `gmail`, `googlecalendar`, `jira`, `linear`, `notion`, `todoist` and `twitter`. It uses an integration when a request or a tool needs it. It keeps no adapter running in the background and receives no messages. The gateway runs an adapter for each integration that is switched on.

#### GET /api/v1/integrations/platforms

List the platforms this server can connect to.

**Required Permissions**: `integrations:read`

**Response**
```json
{
  "platforms": ["github", "gmail", "googlecalendar", "jira", "linear", "notion", "todoist", "twitter"]
}
```

#### GET /api/v1/integrations

List all configured integrations. Passwords and tokens in `config` are masked.

**Required Permissions**: `integrations:read`

**Query Parameters**
- `platform` (optional): Filter by platform
- `enabled` (optional): `true` or `false`

**Response**
```json
{
  "integrations": [
    {
      "id": "0199a1b2-...",
      "platform": "github",
      "displayName": "My GitHub",
      "enabled": true,
      "status": "connected",
      "config": { "...": "..." },
      "messageCount": 0,
      "createdAt": 1700000000000,
      "updatedAt": 1700000000000
    }
  ],
  "total": 1,
  "running": 1
}
```

#### GET /api/v1/integrations/{id}

Get one integration.

**Required Permissions**: `integrations:read`

**Response**: `{ "integration": { ... }, "running": true, "healthy": true }`

#### POST /api/v1/integrations

Create a new integration. The answer is `201` with `{ "integration": { ... } }`. The gateway needs a licence with the feature `custom_integrations`, if licence checks are switched on.

**Required Permissions**: `integrations:write`

**Request Body**
```json
{
  "platform": "telegram",
  "displayName": "My Bot",
  "enabled": true,
  "config": { "botToken": "..." }
}
```

**Email example** (gateway) — receive with IMAP and send with SMTP, here through ProtonMail Bridge:

```bash
curl -X POST http://localhost:18789/api/v1/integrations \
  -H "Authorization: Bearer <jwt-token>" \
  -H "Content-Type: application/json" \
  -d '{
    "platform": "email",
    "displayName": "My Email",
    "enabled": true,
    "config": {
      "imapHost": "127.0.0.1",
      "imapPort": 1143,
      "smtpHost": "127.0.0.1",
      "smtpPort": 1025,
      "tls": false,
      "rejectUnauthorized": false,
      "username": "user@protonmail.com",
      "password": "bridge-app-password",
      "fromAddress": "user@protonmail.com",
      "enableRead": true,
      "enableSend": true,
      "pollIntervalMs": 60000
    }
  }'
```

Config fields:

| Field | Type | Description |
|-------|------|-------------|
| `imapHost` | string | IMAP server hostname (required) |
| `imapPort` | number | IMAP server port (default: 993, or 143 with `tls: false`) |
| `smtpHost` | string | SMTP server hostname (required) |
| `smtpPort` | number | SMTP server port (default: 465, or 587 with `tls: false`) |
| `tls` | boolean | Connect with TLS from the start (default: `true`) |
| `rejectUnauthorized` | boolean | Refuse a certificate that cannot be verified (default: `true`) |
| `username` | string | Email account username (required) |
| `password` | string | Email account password or app-specific password (required) |
| `fromAddress` | string | From address used when sending (default: `username`) |
| `enableRead` | boolean | Receive mail; nothing is fetched unless this is `true` |
| `enableSend` | boolean | Send mail; nothing is sent unless this is `true` |
| `mailbox` | string | Mailbox to read (default: `INBOX`) |
| `pollIntervalMs` | number | How often to poll for new mail in milliseconds (default: 30000) |


#### PUT /api/v1/integrations/{id}

Change an integration. All fields of `POST` are optional.

**Required Permissions**: `integrations:write`

sy-core keeps a stored password or token when the masked value is sent back. When `instanceUrl` changes, the credentials must be sent again.

**Response**: `{ "integration": { ... } }`

#### DELETE /api/v1/integrations/{id}

Delete an integration.

**Required Permissions**: `integrations:write`

**Response** `204 No Content`

#### POST /api/v1/integrations/{id}/test

Test an integration's connection credentials without starting/stopping.

**Required Permissions**: `integrations:write`

**Response**:
```json
{
  "ok": true,
  "message": "Connection successful"
}
```

Returns `{ ok: false, message: "..." }` on failure. The gateway answers `400` if the integration is not running, and only says whether the adapter is healthy if it has no test of its own. sy-core answers `501` for a platform it cannot connect to.

#### POST /api/v1/integrations/{id}/start

Start an integration. sy-core checks the credentials and switches the integration on; it answers `400` if the platform refuses them and `501` for a platform it cannot connect to.

**Required Permissions**: `integrations:write`

**Response**: `{ "message": "..." }`

#### POST /api/v1/integrations/{id}/stop

Stop an integration.

**Required Permissions**: `integrations:write`

**Response**: `{ "message": "Integration stopped" }`

#### POST /api/v1/integrations/{id}/reload

Reload an integration at runtime without restarting the server. Stops the adapter (if running), fetches the latest config from the database, and starts a fresh adapter instance. Use this after updating credentials via `PUT /api/v1/integrations/{id}` to apply changes immediately. Gateway only; sy-core reads the stored credentials for every request.

**Required Permissions**: `integrations:write`

**Response**
```json
{ "message": "Integration reloaded" }
```

#### GET /api/v1/integrations/plugins

List all external integration plugins loaded from `INTEGRATION_PLUGIN_DIR`. sy-core loads no plugins.

**Required Permissions**: `integrations:read`

**Response**
```json
{
  "plugins": [
    {
      "platform": "my-custom-platform",
      "path": "/opt/plugins/my-platform.mjs",
      "hasConfigSchema": true
    }
  ],
  "total": 1
}
```

#### POST /api/v1/integrations/plugins/load

Load an external integration plugin at runtime from an absolute file path. The plugin is registered immediately as a new platform factory. Gateway only.

**Required Permissions**: `integrations:write`

**Request Body**
```json
{ "path": "/opt/plugins/my-platform.mjs" }
```

**Response** (`201 Created`)
```json
{
  "plugin": {
    "platform": "my-custom-platform",
    "path": "/opt/plugins/my-platform.mjs",
    "hasConfigSchema": false
  }
}
```

#### GET /api/v1/integrations/{id}/messages

List messages for an integration. Gateway only.

**Required Permissions**: `integrations:read`

**Query Parameters**
- `limit` (optional): Number of results (default: 50, max: 100)
- `offset` (optional): Pagination offset

**Response**: `{ "messages": [ ... ] }`

#### POST /api/v1/integrations/{id}/messages

Send a message via an integration.

**Required Permissions**: `integrations:write`

**Request Body**
```json
{
  "chatId": "channel-1",
  "text": "Build passed"
}
```

**Response** (201): `{ "platformMessageId": "..." }`

#### POST /api/v1/integrations/message

Send a message to a platform without naming the integration. sy-core only.

**Required Permissions**: `integrations:write`

**Request Body**
```json
{
  "platform": "github",
  "channelId": "owner/repo/issues/12",
  "content": "Build passed"
}
```

**Response** (201)
```json
{
  "status": "sent",
  "platform": "github",
  "channelId": "owner/repo/issues/12",
  "integrationId": "0199a1b2-...",
  "platformMessageId": "..."
}
```

---

### Webhooks

Gateway only: sy-core receives no webhooks. These routes need no token: the signature or secret of the webhook is the proof. They answer:

- `503` if the integration has no `webhookSecret` (`secret` for `custom`), or is not running
- `401` if the signature or secret is missing or wrong. A signature is checked against the bytes of the body as they were sent
- `404` if there is no such integration of this platform
- `413` if the body has more than 1 MB
- `{ "received": true, "duplicate": true }` if the same delivery was processed before

#### POST /api/v1/webhooks/github/{id}

Receive GitHub webhook events and pass them on to the running integration.

**Headers**
- `X-Hub-Signature-256`: HMAC-SHA256 signature
- `X-GitHub-Event`: Event type

GitLab, Jira and Azure DevOps have routes of the same kind: `/api/v1/webhooks/gitlab/{id}` (headers `X-Gitlab-Token` and `X-Gitlab-Event`), `/api/v1/webhooks/jira/{id}` and `/api/v1/webhooks/azure/{id}` (header `X-Webhook-Secret`).

#### POST /api/v1/webhooks/custom/{id}

Receive generic webhook events. The integration (platform `webhook`) must be running.

**Headers**
- `X-Webhook-Signature`: `sha256=<hex digest>`, the HMAC-SHA256 of the body with the `secret` of the integration
- `X-Webhook-Event` (optional): Event type string — used to filter transform rules with a `matchEvent` field

**Request Body** (JSON)
```json
{
  "id": "build-42",
  "senderId": "external-system",
  "senderName": "CI Pipeline",
  "chatId": "channel-1",
  "text": "Build passed",
  "metadata": {}
}
```

`id` is optional. A message without one is processed each time it is sent.

If webhook transform rules exist for this integration, fields in the body may be overridden
by the rule's JSONPath extractions before the payload is normalised.

**Response**: `{ "received": true }`

---

### Webhook Transform Rules

Webhook transform rules reshape the payloads that `POST /api/v1/webhooks/custom/{id}` receives into
message fields, without writing a custom adapter. Rules are applied in `priority` order (lowest
number first). sy-core stores the rules but does not use them, because it receives no webhooks.

#### GET /api/v1/webhook-transforms

List all webhook transform rules.

**Required Permissions**: `integrations:read`

**Query Parameters**
| Parameter | Type | Description |
|-----------|------|-------------|
| `integrationId` | string | Filter to rules for this integration (plus global rules) |
| `enabled` | boolean | Filter by enabled state |

**Response**
```json
{
  "rules": [
    {
      "id": "01234abc...",
      "integrationId": "intg_abc123",
      "name": "GitHub push text",
      "matchEvent": "push",
      "priority": 10,
      "enabled": true,
      "extractRules": [
        { "field": "text",     "path": "$.head_commit.message" },
        { "field": "senderId", "path": "$.pusher.name", "default": "github-bot" }
      ],
      "template": "{{text}} — by {{senderId}}",
      "createdAt": 1700000000000,
      "updatedAt": 1700000000000
    }
  ],
  "total": 1
}
```

#### GET /api/v1/webhook-transforms/{id}

Get a single webhook transform rule.

**Required Permissions**: `integrations:read`

**Response**
```json
{
  "rule": { "id": "...", "name": "...", "..." : "..." }
}
```

#### POST /api/v1/webhook-transforms

Create a new webhook transform rule.

**Required Permissions**: `integrations:write`

**Request Body**
```json
{
  "name": "GitHub push text",
  "integrationId": "intg_abc123",
  "matchEvent": "push",
  "priority": 10,
  "enabled": true,
  "extractRules": [
    { "field": "text",     "path": "$.head_commit.message" },
    { "field": "senderId", "path": "$.pusher.name", "default": "github-bot" },
    { "field": "repo",     "path": "$.repository.full_name" }
  ],
  "template": "[{{repo}}] {{text}} — by {{senderId}}"
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `name` | string | Yes | Human-readable rule name |
| `integrationId` | string\|null | No | Target integration; `null` = applies to all webhook integrations |
| `matchEvent` | string\|null | No | Only apply when `X-Webhook-Event` header equals this value |
| `priority` | integer | No | Application order; lower = first (default: `100`) |
| `enabled` | boolean | No | Whether rule is active (default: `true`) |
| `extractRules` | array | No | JSONPath extraction instructions (see below) |
| `template` | string\|null | No | `{{field}}` template rendered to produce `text` |

**ExtractRule object**

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `field` | string | Yes | Target field: `text`, `senderId`, `senderName`, `chatId`, or any custom metadata key |
| `path` | string | Yes | JSONPath expression: `$.field`, `$.a.b`, `$.arr[0].field` |
| `default` | string | No | Fallback value when the path yields no match |

**Response** (201)
```json
{
  "rule": { "id": "...", "name": "GitHub push text", "..." : "..." }
}
```

#### PUT /api/v1/webhook-transforms/{id}

Update a webhook transform rule (partial update).

**Required Permissions**: `integrations:write`

**Request Body** — any subset of the POST fields, without `integrationId`

**Response**
```json
{
  "rule": { "id": "...", "..." : "..." }
}
```

#### DELETE /api/v1/webhook-transforms/{id}

Delete a webhook transform rule.

**Required Permissions**: `integrations:write`

**Response** `204 No Content`

---

### Outbound Webhooks

Outbound webhooks let external systems subscribe to SecureYeoman integration events. When a
subscribed event occurs (e.g. a message is received, an integration starts), SecureYeoman POSTs
a JSON payload to every enabled matching URL, and tries again up to three times. sy-core stores the
subscriptions but does not deliver them; `POST /api/v1/outbound-webhooks/{id}/test` answers `501`.

**Payload shape:**
```json
{
  "event": "message.inbound",
  "timestamp": 1700000000000,
  "data": {
    "integrationId": "intg_abc123",
    "platform": "slack",
    "senderId": "U012AB3CD",
    "senderName": "Alice",
    "chatId": "C1234567",
    "text": "Hello agent!",
    "timestamp": 1700000000000
  }
}
```

**Available event types:**

| Event | Fires when |
|-------|-----------|
| `message.inbound` | A message is received from any integration |
| `message.outbound` | A message is sent via any integration |
| `integration.started` | An adapter starts successfully |
| `integration.stopped` | An adapter is stopped |
| `integration.error` | An adapter fails to start |

**Security headers:**
- `X-SecureYeoman-Event`: event type string (always present)
- `X-Webhook-Signature`: `sha256=<hmac>` (present only when `secret` is configured)

#### GET /api/v1/outbound-webhooks

List outbound webhook subscriptions.

**Required Permissions**: `integrations:read`

**Query Parameters**
| Parameter | Type | Description |
|-----------|------|-------------|
| `enabled` | boolean | Filter by enabled state |

No answer has the `secret`; `hasSecret` says whether there is one.

**Response**
```json
{
  "webhooks": [
    {
      "id": "01234abc...",
      "name": "Notify n8n",
      "url": "https://n8n.example.com/webhook/abc",
      "hasSecret": false,
      "events": ["message.inbound", "integration.error"],
      "enabled": true,
      "lastFiredAt": 1700000000000,
      "lastStatusCode": 200,
      "consecutiveFailures": 0,
      "createdAt": 1700000000000,
      "updatedAt": 1700000000000
    }
  ],
  "total": 1
}
```

#### GET /api/v1/outbound-webhooks/{id}

Get a single outbound webhook subscription.

**Required Permissions**: `integrations:read`

**Response**
```json
{ "webhook": { "id": "...", "..." : "..." } }
```

#### POST /api/v1/outbound-webhooks

Create a new outbound webhook subscription.

**Required Permissions**: `integrations:write`

**Request Body**
```json
{
  "name": "Notify n8n",
  "url": "https://n8n.example.com/webhook/abc",
  "secret": "my-signing-secret",
  "events": ["message.inbound", "integration.error"],
  "enabled": true
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `name` | string | Yes | Human-readable name |
| `url` | string | Yes | Target callback URL. It must be a public address |
| `secret` | string\|null | No | HMAC-SHA256 signing secret |
| `events` | string[] | No | Event types to subscribe to (default: `[]`) |
| `enabled` | boolean | No | Whether subscription is active (default: `true`) |

**Response** (201)
```json
{ "webhook": { "id": "...", "name": "Notify n8n", "..." : "..." } }
```

#### PUT /api/v1/outbound-webhooks/{id}

Update an outbound webhook subscription (partial update).

**Required Permissions**: `integrations:write`

**Response**
```json
{ "webhook": { "id": "...", "..." : "..." } }
```

#### DELETE /api/v1/outbound-webhooks/{id}

Delete an outbound webhook subscription.

**Required Permissions**: `integrations:write`

**Response** `204 No Content`

---

### MCP Servers

#### GET /api/v1/mcp/servers

List configured MCP servers. An entry's `env` has the names of its variables;
each value is `[REDACTED]`. The same goes for every other response with a server
in it.

**Required Permissions**: `mcp:read`

**Response**
```json
{
  "servers": [
    {
      "id": "01234abc...",
      "name": "YEOMAN MCP",
      "description": "Built-in MCP server",
      "transport": "streamable-http",
      "url": "http://127.0.0.1:3001",
      "enabled": true,
      "createdAt": 1700000000000,
      "updatedAt": 1700000000000
    }
  ],
  "total": 1
}
```

#### POST /api/v1/mcp/servers

Add an MCP server, or update the one that has this name already (the answer is then `200` instead of `201`). Optionally include a tool manifest to register tools without protocol discovery. sy-core does not ask a server for its tools: it only knows the ones in `tools`.

**Required Permissions**: `mcp:write`

**Request Body**
```json
{
  "name": "My MCP Server",
  "description": "Optional description",
  "transport": "stdio",
  "command": "npx",
  "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
  "env": {},
  "enabled": true,
  "tools": [
    { "name": "tool_name", "description": "What the tool does" }
  ]
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `name` | string | Yes | Server display name |
| `description` | string | No | Short description |
| `transport` | string | No | `stdio`, `sse`, or `streamable-http` (default: `stdio`) |
| `command` | string | No | Command for stdio transport |
| `args` | string[] | No | Arguments for stdio command |
| `url` | string | No | URL for SSE / streamable-http transport |
| `env` | object | No | Environment variables. Stored when the server is new; posting the name of an existing server leaves its values as they are. Answers name them but hold no value: `[REDACTED]` on sy-core, an empty string on the gateway |
| `enabled` | boolean | No | Whether server is enabled (default: true) |
| `tools` | array | No | Pre-register tool manifest (skips protocol discovery) |

**Response** (201)
```json
{
  "server": { "id": "...", "name": "My MCP Server", "..." : "..." }
}
```

`400` for a new server with an `env` value of `[REDACTED]`. `403` for the name
`YEOMAN MCP`, which only the bundled MCP service or an administrator can register.

#### PATCH /api/v1/mcp/servers/{id}

Toggle an MCP server enabled/disabled. The tools of a disabled server are not listed and cannot be called.

**Required Permissions**: `mcp:write`

**Request Body**
```json
{
  "enabled": false
}
```

**Response**
```json
{
  "server": { "id": "...", "name": "...", "enabled": false, "..." : "..." },
  "tools": []
}
```

#### DELETE /api/v1/mcp/servers/{id}

Remove an MCP server and its tools.

**Required Permissions**: `mcp:write`

**Response** `204 No Content`

#### GET /api/v1/mcp/tools

List the tools of the enabled MCP servers. Tools of the built-in server that are switched off in the feature toggles or by the security policy are left out.

**Required Permissions**: `mcp:read`

**Response**
```json
{
  "tools": [
    {
      "name": "knowledge_search",
      "description": "Search the SecureYeoman knowledge base",
      "inputSchema": {},
      "serverId": "abc123",
      "serverName": "YEOMAN MCP"
    }
  ],
  "total": 34
}
```

#### POST /api/v1/mcp/tools/call

Call a tool on an MCP server. Gateway only: sy-core answers `501`.

**Required Permissions**: `mcp:execute`

**Request Body**
```json
{
  "serverId": "abc123",
  "toolName": "knowledge_search",
  "args": { "query": "TypeScript" }
}
```

**Response**
```json
{
  "result": { "..." : "..." }
}
```

#### GET /api/v1/mcp/resources

List exposed resources from MCP servers. On sy-core the list is always empty.

**Required Permissions**: `mcp:read`

**Response**
```json
{
  "resources": [],
  "total": 0
}
```

#### GET /api/v1/mcp/config

Get MCP feature toggles (persisted in database).

**Required Permissions**: `mcp:read`

**Response** (shortened; there is a flag for each group of tools)
```json
{
  "exposeGit": false,
  "exposeFilesystem": false,
  "exposeWeb": false,
  "exposeWebScraping": true,
  "exposeWebSearch": true,
  "exposeBrowser": false
}
```

#### PATCH /api/v1/mcp/config

Update MCP feature toggles.

**Required Permissions**: `mcp:write`

**Request Body**
```json
{
  "exposeWeb": true,
  "exposeWebScraping": true,
  "exposeWebSearch": true
}
```

All fields are optional. Only provided fields are updated.

### MCP Health Monitoring

#### GET /api/v1/mcp/health

Get what the last check of each MCP server found. sy-core has an entry for every server, with the status `unknown` until it was checked. It checks only when asked to.

**Required Permissions**: `mcp:read`

**Response**
```json
{
  "health": [
    {
      "serverId": "abc123",
      "status": "healthy",
      "latencyMs": 42,
      "consecutiveFailures": 0,
      "lastCheckedAt": 1700000000000,
      "lastSuccessAt": 1700000000000,
      "lastError": null
    }
  ]
}
```

| Field | Type | Description |
|-------|------|-------------|
| `status` | string | `healthy`, `degraded`, `unhealthy`, or `unknown` |
| `latencyMs` | number\|null | Last successful check latency in milliseconds |
| `consecutiveFailures` | number | Number of consecutive failed health checks |
| `lastCheckedAt` | number\|null | Unix timestamp of last health check |
| `lastSuccessAt` | number\|null | Unix timestamp of last successful check |
| `lastError` | string\|null | Error message from last failed check |

#### GET /api/v1/mcp/servers/{id}/health

Get health status of a specific server.

**Required Permissions**: `mcp:read`

**Response**: Same shape as a single health entry above. On the gateway `404` if the server was not checked yet; on sy-core its status is then `unknown`.

#### POST /api/v1/mcp/servers/{id}/health/check

Trigger an immediate health check for a specific server.

**Required Permissions**: `mcp:write`

**Response**: Returns the updated health entry. sy-core waits up to 10 seconds for the server. One that cannot be asked, because it runs as a command or its URL is not a public http(s) address, stays `unknown`, and `lastError` gives the reason. The bundled MCP service is asked wherever it runs. After five failures in a row, `degraded` becomes `unhealthy`.

### MCP Credential Management

Credentials are encrypted at rest using AES-256-GCM. Values are never returned via the API — only keys are listed.

#### GET /api/v1/mcp/servers/{id}/credentials

List credential keys stored for a server (never returns values).

**Required Permissions**: `mcp:read`

**Response**
```json
{
  "keys": ["API_TOKEN", "SECRET_KEY"]
}
```

#### PUT /api/v1/mcp/servers/{id}/credentials/{key}

Store or update an encrypted credential for a server. sy-core does not use the credentials yet, because it does not run MCP tools.

**Required Permissions**: `mcp:write`

**Request Body**
```json
{
  "value": "sk-abc123..."
}
```

**Response**
```json
{
  "message": "Credential stored"
}
```

#### DELETE /api/v1/mcp/servers/{id}/credentials/{key}

Delete a credential.

**Required Permissions**: `mcp:write`

**Response** `204 No Content`

---

### Agents

#### GET /api/v1/agents/profiles

List all agent profiles (built-in and custom).

**Required Permissions**: `agents:read`

**Response**
```json
{
  "profiles": [
    {
      "id": "builtin-researcher",
      "type": "llm",
      "name": "researcher",
      "description": "Information gathering and analysis specialist",
      "maxTokenBudget": 50000,
      "allowedTools": [],
      "defaultModel": null,
      "isBuiltin": true
    }
  ]
}
```

The gateway adds `total` and accepts `limit` and `offset`.

#### GET /api/v1/agents/profiles/{id}

Get a specific agent profile.

**Required Permissions**: `agents:read`

**Response**: The profile, in the shape of an entry of the list.

#### POST /api/v1/agents/profiles

Create a custom agent profile.

**Required Permissions**: `agents:write`

**Request Body**
```json
{
  "name": "custom-specialist",
  "description": "Custom specialist profile",
  "systemPrompt": "You are a specialist in...",
  "maxTokenBudget": 40000,
  "allowedTools": [],
  "defaultModel": null
}
```

`type` can be `llm` (default), `binary` or `mcp-bridge`. `maxTokenBudget` is 1 to 500000 (default: 50000).

**Response** (201): `{ "profile": { ... } }`

#### PUT /api/v1/agents/profiles/{id}

Update a custom agent profile. sy-core refuses built-in profiles (`404`).

**Required Permissions**: `agents:write`

**Response**: `{ "profile": { ... } }`

#### DELETE /api/v1/agents/profiles/{id}

Delete a custom agent profile. Refuses built-in profiles (`404` on sy-core, `403` on the gateway); sy-core also refuses, with `409`, those with delegations on record.

**Required Permissions**: `agents:write`

**Response** `204 No Content`

#### POST /api/v1/agents/delegate

Run a task with an agent profile and wait for the result. A failed or timed-out run is also answered with `201`; see `status` and `error`.

**Required Permissions**: `agents:write`

**Request Body**
```json
{
  "profile": "builtin-researcher",
  "task": "Research the latest TypeScript 5.x features",
  "context": "Focus on decorator metadata and type-safe configuration",
  "maxTokenBudget": 30000,
  "timeout": 120000
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `profile` | string | Yes | Profile ID or name |
| `task` | string | Yes | Natural language task description |
| `context` | string | No | Additional context from parent |
| `maxTokenBudget` | number | No | Token budget; the budget of the profile is the upper limit. The gateway uses at least 20000 |
| `maxDepth` | number | No | How deep sub-agents may delegate again, 1-10 (default: 3) |
| `timeout` | number | No | Timeout in ms (default: 300000, max: 600000) |

**Response** (201)
```json
{
  "delegationId": "01234abc...",
  "profile": "researcher",
  "status": "completed",
  "result": "TypeScript 5.x introduces...",
  "error": null,
  "tokenUsage": { "prompt": 1200, "completion": 800, "total": 2000 },
  "durationMs": 5400,
  "subDelegations": []
}
```

sy-core answers `403` when the security policy does not allow sub-agents, `404` for an unknown profile and `429` when five delegations run already. The gateway answers `400` in these cases.

#### GET /api/v1/agents/delegations

List delegations with filtering and pagination.

**Required Permissions**: `agents:read`

**Query Parameters**
- `status` (optional): Filter by status (`pending`, `running`, `completed`, `failed`, `cancelled`, `timeout`)
- `profileId` (optional): Filter by profile ID
- `limit` (optional): Number of results (default: 20, max: 100)
- `offset` (optional): Pagination offset

**Response**
```json
{
  "delegations": [...],
  "total": 25
}
```

#### GET /api/v1/agents/delegations/active

List currently active (running) delegations.

**Required Permissions**: `agents:read`

**Response**: `{ "delegations": [ ... ], "total": 1 }`

#### GET /api/v1/agents/delegations/{id}

Get delegation detail including full delegation tree.

**Required Permissions**: `agents:read`

**Response**
```json
{
  "delegation": { "..." : "..." },
  "tree": [
    { "id": "...", "parentDelegationId": null, "depth": 0, "status": "completed" },
    { "id": "...", "parentDelegationId": "...", "depth": 1, "status": "completed" }
  ]
}
```

#### POST /api/v1/agents/delegations/{id}/cancel

Cancel an active delegation.

**Required Permissions**: `agents:write`

**Response**: `204 No Content` on sy-core, `{ "success": true }` on the gateway. sy-core answers `404` if the delegation is not running.

#### GET /api/v1/agents/delegations/{id}/messages

Get the conversation of a delegation.

**Required Permissions**: `agents:read`

**Response**
```json
{
  "messages": [
    { "role": "system", "content": "You are a researcher...", "tokenCount": 50 },
    { "role": "user", "content": "Research TypeScript generics", "tokenCount": 10 },
    { "role": "assistant", "content": "TypeScript generics allow...", "tokenCount": 200 }
  ]
}
```

#### GET /api/v1/agents/config

Get current delegation configuration.

**Required Permissions**: `agents:read`

**Response**
```json
{
  "config": {
    "enabled": true,
    "maxDepth": 3,
    "defaultTimeout": 300000,
    "maxConcurrent": 5,
    "tokenBudget": { "default": 50000, "max": 200000 },
    "context": { "sealOnComplete": true, "brainWriteScope": "delegated" }
  },
  "allowedBySecurityPolicy": true
}
```

`enabled` is the stored choice; whether agents may run at all is decided by `allowSubAgents` in the security policy, which `allowedBySecurityPolicy` reports. On sy-core `context` is missing and the highest token budget is 500000.

#### PATCH /api/v1/agents/config

Set `enabled`. Answers like `GET /api/v1/agents/config`.

**Required Permissions**: `agents:write`

**Request Body**
```json
{ "enabled": true }
```

---

### Extensions

On the gateway these routes exist only when `extensions.enabled` is set in the configuration (default: off). sy-core stores extensions, hooks and webhooks, but does not run or call them.

#### GET /api/v1/extensions

List all registered extensions.

**Required Permissions**: `extensions:read`

**Response** (the gateway leaves out `enabled` and `createdAt`)
```json
{
  "extensions": [
    {
      "id": "0199a1b2-...",
      "name": "custom-logger",
      "version": "1.0.0",
      "hooks": [{ "point": "ai:before-request", "semantics": "observe", "priority": 100 }],
      "enabled": true,
      "createdAt": 1700000000000
    }
  ]
}
```

#### POST /api/v1/extensions

Register an extension.

**Required Permissions**: `extensions:write`

**Request Body**
```json
{
  "name": "custom-logger",
  "version": "1.0.0",
  "hooks": [{ "point": "ai:before-request", "semantics": "observe", "priority": 100 }]
}
```

`semantics` is `observe`, `transform` or `veto`. `id` and `priority` are optional.

**Response** (201): `{ "extension": { ... } }`

#### DELETE /api/v1/extensions/{id}

Remove an extension.

**Required Permissions**: `extensions:write`

**Response** `204 No Content`

#### GET /api/v1/extensions/hooks

List the registered hooks.

**Required Permissions**: `extensions:read`

**Query Parameters**
- `extensionId` (optional): Filter by extension
- `hookPoint` (optional): Filter by hook point

**Response**
```json
{
  "hooks": [
    {
      "id": "0199a1b2-...",
      "hookPoint": "ai:before-request",
      "extensionId": "0199a1b3-...",
      "priority": 100,
      "semantics": "observe"
    }
  ]
}
```

#### GET /api/v1/extensions/webhooks

List all registered webhooks. No answer has the `secret`; `hasSecret` says whether there is one.

**Required Permissions**: `extensions:read`

**Response** (sy-core)
```json
{
  "webhooks": [
    {
      "id": "0199a1b2-...",
      "hookPoints": ["security:auth-failure"],
      "url": "https://siem.example.com/api/events",
      "hasSecret": true,
      "enabled": true,
      "createdAt": 1700000000000
    }
  ]
}
```

#### POST /api/v1/extensions/webhooks

Register a webhook for one or more hook points.

**Required Permissions**: `extensions:write`

**Request Body**
```json
{
  "hookPoints": ["security:auth-failure"],
  "url": "https://siem.example.com/api/events",
  "secret": "optional-hmac-secret",
  "enabled": true
}
```

**Response** (201): `{ "webhook": { ... } }`

#### PUT /api/v1/extensions/webhooks/{id}

Change a webhook. All fields of `POST` are optional.

**Required Permissions**: `extensions:write`

**Response**: `{ "webhook": { ... } }`

#### DELETE /api/v1/extensions/webhooks/{id}

Remove a webhook.

**Required Permissions**: `extensions:write`

**Response** `204 No Content`

#### POST /api/v1/extensions/discover

Look for extensions in a directory without registering them. Gateway only: sy-core answers `501`.

**Required Permissions**: `extensions:read`

**Request Body**: `{ "directory": "/path/to/extensions" }`. Without `directory`, the configured one is searched.

**Response**
```json
{
  "manifests": [{ "id": "new-extension", "name": "new-extension", "version": "1.0.0", "hooks": [] }],
  "count": 1
}
```

---

### Execution

On the gateway these routes exist only when `execution.enabled` is set in the configuration (default: off). sy-core cannot run code: it only shows and ends stored sessions, shows the history and decides pending approvals.

#### POST /api/v1/execution/run

Run code as a child process with the rights of the gateway; it is not sandboxed. Gateway only: sy-core answers `501`.

**Required Permissions**: `execution:execute`

**Request Body**
```json
{
  "runtime": "python",
  "code": "print('Hello, world!')",
  "sessionId": "optional-session-id"
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `runtime` | enum | Yes | `node`, `python`, `shell`; it must be in `execution.allowedRuntimes` of the configuration (default: only `node`) |
| `code` | string | Yes | Code to execute |
| `sessionId` | string | No | Reuse an existing session |
| `timeout` | number | No | Timeout in ms, 100 to 300000 |

**Response** `202 Accepted`
```json
{
  "id": "0199a1b2-...",
  "sessionId": "0199a1b3-...",
  "stdout": "Hello, world!\n",
  "stderr": "",
  "exitCode": 0,
  "truncated": false,
  "duration": 120
}
```

If the code needs an approval first, the answer is also `202`:
```json
{
  "error": "...",
  "approvalId": "0199a1b2-...",
  "status": "pending_approval"
}
```

After it was [approved](#post-apiv1executionapproveid), send the same request again as the same user.

#### GET /api/v1/execution/sessions

List execution sessions.

**Required Permissions**: `execution:read`

**Query Parameters**
- `limit` (optional): Number of results (default: 20, max: 100)
- `offset` (optional): Pagination offset

**Response**
```json
{
  "sessions": [
    {
      "id": "0199a1b2-...",
      "runtime": "python",
      "status": "active",
      "createdAt": 1700000000000,
      "lastActivity": 1700000060000
    }
  ],
  "total": 1
}
```

`status` is `active`, `expired` or `terminated`.

#### DELETE /api/v1/execution/sessions/{sessionId}

End an active execution session.

**Required Permissions**: `execution:write`

**Response** `204 No Content`

#### GET /api/v1/execution/history

Get the code execution history.

**Required Permissions**: `execution:read`

**Query Parameters**
- `sessionId` (optional): Filter by session
- `limit` (optional): Number of results (default: 20, max: 100)
- `offset` (optional): Pagination offset

**Response**
```json
{
  "executions": [
    {
      "id": "0199a1b2-...",
      "sessionId": "0199a1b3-...",
      "exitCode": 0,
      "stdout": "hello\n",
      "stderr": "",
      "duration": 120,
      "truncated": false,
      "createdAt": 1700000000000
    }
  ],
  "total": 100
}
```

#### POST /api/v1/execution/approve/{id}

Approve a pending code execution request. `{id}` is the `approvalId` from `POST /api/v1/execution/run`. Which requests need an approval is set by `execution.approvalPolicy` (`none`, `first-time` or `always`; default: `first-time`). On the gateway an approval is good for one run, with `always` of exactly this code, and is void 24 hours after it was asked for.

**Required Permissions**: `execution:write`

**Response**: `{ "approval": { ... } }`. `404` if nothing is pending under this ID.

#### DELETE /api/v1/execution/approve/{id}

Reject a pending code execution request.

**Required Permissions**: `execution:write`

**Response**: `{ "approval": { ... } }` on sy-core, `204 No Content` on the gateway.

---

### A2A Protocol

On the gateway these routes exist only when `a2a.enabled` is set in the configuration (default: off). sy-core manages peers, but it cannot find them on the network or delegate tasks to them.

#### GET /api/v1/a2a/peers

List known A2A peers.

**Required Permissions**: `agents:read`

**Query Parameters**
- `status` (optional): Filter by status
- `trustLevel` (optional): `untrusted`, `verified` or `trusted`
- `limit` (optional): Number of results (default: 20)
- `offset` (optional): Pagination offset

**Response**
```json
{
  "peers": [
    {
      "id": "agent_xyz",
      "name": "JARVIS",
      "url": "https://agent.example.com",
      "publicKey": "base64...",
      "trustLevel": "verified",
      "status": "online",
      "lastSeen": 1700000000000,
      "capabilities": [{ "name": "chat", "description": "...", "version": "1.0.0" }]
    }
  ],
  "total": 1
}
```

#### POST /api/v1/a2a/peers

Register a new A2A peer. The server asks `<url>/.well-known/a2a-agent` who the peer is. The new peer is `untrusted`. The gateway needs a licence with the feature `a2a_federation`, if licence checks are switched on.

**Required Permissions**: `agents:write`

**Request Body**
```json
{
  "url": "https://agent.example.com",
  "name": "JARVIS"
}
```

`url` must be a public address. `name` is optional.

**Response** (201): `{ "peer": { ... } }`. sy-core answers `409` if the peer is registered already.

#### PUT /api/v1/a2a/peers/{peerId}/trust

Set how far a peer is trusted.

**Required Permissions**: `agents:write`

**Request Body**: `{ "trustLevel": "verified" }` — `untrusted`, `verified` or `trusted`

**Response**: `{ "peer": { ... } }`

#### DELETE /api/v1/a2a/peers/{peerId}

Remove an A2A peer.

**Required Permissions**: `agents:write`

**Response** `204 No Content`

#### POST /api/v1/a2a/discover

Look for A2A peers, in the way that `a2a.discoveryMethod` sets (`manual`, `mdns` or `hybrid`; default: `manual`). Gateway only: sy-core answers `501`.

**Required Permissions**: `agents:write` on sy-core, `agents:read` on the gateway

**Response**: `{ "discovered": [ ... ] }`, in the shape of the entries of `GET /api/v1/a2a/peers`.

#### POST /api/v1/a2a/delegate

Send a task to a remote A2A peer. Gateway only: sy-core answers `501`. No SecureYeoman server carries out a task that it receives this way.

**Required Permissions**: `agents:write`

**Request Body**
```json
{
  "peerId": "agent_xyz",
  "task": "Research the latest A2A protocol specifications"
}
```

**Response** (201): `{ "message": { ... } }`. `404` if the peer is unknown or cannot be reached.

#### GET /api/v1/a2a/messages

List A2A protocol messages.

**Required Permissions**: `agents:read`

**Query Parameters**
- `peerId` (optional): Filter by peer
- `limit` (optional): Number of results (default: 20)
- `offset` (optional): Pagination offset

**Response**
```json
{
  "messages": [
    {
      "id": "0199a1b2-...",
      "type": "a2a:delegate",
      "fromPeerId": "agent_abc",
      "toPeerId": "agent_xyz",
      "payload": {},
      "timestamp": 1700000000000
    }
  ],
  "total": 1
}
```

---

### Proactive Assistance

The gateway has these routes only if the security policy `allowProactive` is on, or `proactive.enabled` is set in the configuration, when it starts. sy-core keeps triggers but runs none: creating, enabling and testing a trigger and approving a suggestion answer `501`, and there are no patterns. A single trigger is answered as an object of its own, without a wrapper.

#### GET /api/v1/proactive/triggers

List all configured triggers.

**Required Permissions**: `proactive:read`

**Query Parameters**
- `type` (optional): Filter by trigger type (`schedule`, `event`, `pattern`, `webhook`, `llm`)
- `enabled` (optional): Filter by enabled state (`true` or `false`)
- `limit` (optional): Number of results (default: 20, max: 100)
- `offset` (optional): Pagination offset

**Response**
```json
{
  "triggers": [
    {
      "id": "0199a1b2-...",
      "name": "Morning summary",
      "description": "Summarize tasks for the day",
      "enabled": true,
      "type": "schedule",
      "condition": { "type": "schedule", "cron": "0 9 * * 1-5", "timezone": "UTC" },
      "action": { "type": "message", "content": "Time for the daily summary" },
      "approvalMode": "suggest",
      "cooldownMs": 0,
      "limitPerDay": 0,
      "builtin": false,
      "lastFiredAt": "2026-02-16T09:00:00.000Z",
      "fireCount": 42,
      "createdAt": "2026-02-01T00:00:00.000Z",
      "updatedAt": "2026-02-16T09:00:00.000Z"
    }
  ],
  "total": 12
}
```

#### POST /api/v1/proactive/triggers

Create a new trigger. Gateway only: sy-core answers `501`.

**Required Permissions**: `proactive:write`

**Request Body**
```json
{
  "name": "Deployment Reminder",
  "description": "Remind to check the deployment on weekdays",
  "enabled": true,
  "type": "schedule",
  "condition": { "type": "schedule", "cron": "0 16 * * 1-5", "timezone": "UTC" },
  "action": { "type": "message", "content": "Check the state of the deployment" },
  "approvalMode": "suggest"
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `name` | string | Yes | Display name (1–256 chars) |
| `description` | string | No | Short description (max 1024 chars) |
| `type` | enum | Yes | `schedule`, `event`, `pattern`, `webhook`, or `llm` |
| `condition` | object | Yes | When the trigger fires; `type` as above (see below) |
| `action` | object | Yes | What it does (see below) |
| `enabled` | boolean | No | Whether the trigger is active (default: `true`) |
| `approvalMode` | enum | No | `auto`: act at once; `suggest` or `manual`: put a suggestion in the queue (default: `suggest`) |
| `cooldownMs` | number | No | Shortest time between two runs in ms (default: `0`) |
| `limitPerDay` | number | No | Most runs per day; `0` means no limit (default: `0`) |

**Condition by type**:

| Type | Fields |
|------|--------|
| `schedule` | `cron`; optional `timezone` (default: `UTC`) |
| `event` | `eventType`; optional `filter` object |
| `pattern` | `patternId` of a detected pattern; optional `minConfidence` (default: 0.7) |
| `webhook` | `path`; optional `secret` and `method` (default: `POST`) |
| `llm` | `prompt`; optional `model` and `evaluationIntervalMs` (default: 3600000) |

**Action by type**:

| Type | Fields |
|------|--------|
| `message` | `content`; optional `channel` and `targets` |
| `webhook` | `url`; optional `method`, `headers`, `body` and `timeoutMs` (default: 5000) |
| `remind` | `content`; optional `delayMs` and `category` |
| `execute` | `taskName`; optional `taskInput` and `agentProfile` |
| `learn` | `content`; optional `memoryType`, `category` and `importance` |

**Response** (201): The trigger, in the shape of an entry of `GET /api/v1/proactive/triggers`.

#### GET /api/v1/proactive/triggers/:id

Get a specific trigger by ID.

**Required Permissions**: `proactive:read`

**Response**: The trigger, in the shape of an entry of `GET /api/v1/proactive/triggers`.

#### PATCH /api/v1/proactive/triggers/:id

Update a trigger. All fields of `POST` are optional. Gateway only.

**Required Permissions**: `proactive:write`

**Request Body**
```json
{
  "name": "Morning Standup",
  "condition": { "type": "schedule", "cron": "0 8 * * 1-5", "timezone": "America/New_York" }
}
```

**Response**: The changed trigger.

#### DELETE /api/v1/proactive/triggers/:id

Delete a trigger.

**Required Permissions**: `proactive:write`

**Response** `204 No Content`

#### POST /api/v1/proactive/triggers/:id/enable

Enable a trigger. Gateway only: sy-core answers `501`.

**Required Permissions**: `proactive:write`

**Response**: The trigger.

#### POST /api/v1/proactive/triggers/:id/disable

Disable a trigger without deleting it.

**Required Permissions**: `proactive:write`

**Response**: The trigger.

#### POST /api/v1/proactive/triggers/:id/test

Fire a trigger immediately, whatever its condition says. Gateway only: sy-core answers `501`.

**Required Permissions**: `proactive:write`

**Response**
```json
{
  "success": true,
  "message": "..."
}
```

#### GET /api/v1/proactive/triggers/builtin

List all built-in triggers. The answer has the shape of `GET /api/v1/proactive/triggers`.

**Required Permissions**: `proactive:read`

| ID | Name | Fires |
|----|------|-------|
| `builtin-daily-standup` | Daily Standup Reminder | On weekdays at 09:00 UTC |
| `builtin-weekly-summary` | Weekly Summary | On Fridays at 17:00 UTC |
| `builtin-contextual-followup` | Contextual Follow-up | When an unfinished conversation is detected |
| `builtin-integration-health` | Integration Health Alert | When an integration disconnects |
| `builtin-security-digest` | Security Alert Digest | Every day at 08:00 UTC |

All of them are off by default.

#### POST /api/v1/proactive/triggers/builtin/:id/enable

Enable a built-in trigger by its ID. Gateway only.

**Required Permissions**: `proactive:write`

**Response**: The trigger.

---

#### GET /api/v1/proactive/suggestions

List suggestions in the queue.

**Required Permissions**: `proactive:read`

**Query Parameters**
- `status` (optional): Filter by status (`pending`, `approved`, `dismissed`, `executed`, `expired`)
- `triggerId` (optional): Filter by the trigger that generated the suggestion
- `limit` (optional): Number of results (default: 20, max: 100)
- `offset` (optional): Pagination offset

**Response**
```json
{
  "suggestions": [
    {
      "id": "0199a1b2-...",
      "triggerId": "0199a1b3-...",
      "triggerName": "Morning summary",
      "action": { "type": "message", "content": "Time for the daily summary" },
      "context": {},
      "confidence": 1,
      "suggestedAt": "2026-02-16T09:00:00.000Z",
      "status": "pending",
      "expiresAt": "2026-02-17T09:00:00.000Z"
    }
  ],
  "total": 5
}
```

#### POST /api/v1/proactive/suggestions/:id/approve

Approve a pending suggestion and carry out its action. Gateway only: sy-core answers `501`.

**Required Permissions**: `proactive:write`

**Response**: `{ "success": true, "message": "..." }`

#### POST /api/v1/proactive/suggestions/:id/dismiss

Dismiss a pending suggestion without carrying it out.

**Required Permissions**: `proactive:write`

**Response**: `{ "success": true }`

#### DELETE /api/v1/proactive/suggestions/expired

Clear all expired suggestions from the queue.

**Required Permissions**: `proactive:write`

**Response**: `{ "deleted": 3 }` on sy-core, `204 No Content` on the gateway.

---

#### GET /api/v1/proactive/patterns

List the patterns detected in the memories of the assistant. On sy-core the list is always empty.

**Required Permissions**: `proactive:read`

**Response**
```json
{
  "patterns": [
    {
      "id": "...",
      "type": "temporal",
      "description": "User frequently asks for deployment help on Monday mornings",
      "confidence": 0.87,
      "occurrences": 6,
      "lastSeen": 1700000000000,
      "context": {}
    }
  ]
}
```

`type` is `temporal`, `sequential` or `contextual`.

#### POST /api/v1/proactive/patterns/:id/convert

Create a trigger from a detected pattern. Gateway only.

**Required Permissions**: `proactive:write`

**Response**: The new trigger. `404` if there is no such pattern.

---

#### GET /api/v1/proactive/status

Get the state of proactive assistance. On sy-core `initialized` and `enabled` are always `false`, and there is no `config`.

**Required Permissions**: `proactive:read`

**Response**
```json
{
  "initialized": true,
  "enabled": true,
  "triggers": { "total": 6, "enabled": 1, "byType": { "schedule": 4, "event": 1, "pattern": 1, "webhook": 0, "llm": 0 } },
  "suggestions": { "pending": 0 },
  "patterns": { "detected": 3 },
  "config": { "defaultApprovalMode": "suggest", "maxQueueSize": 50, "learningEnabled": true }
}
```

---

## Multimodal I/O (Phase 7.3)

The gateway has these routes only if the security policy `allowMultimodal` is on, or `multimodal.enabled` is set in the configuration, when it starts. While the policy is off, every request answers `403`. On sy-core analyzing images, transcribing, speaking, generating images and haptic feedback answer `501`.

**Required Permissions**: `multimodal:write` for `POST`, `multimodal:read` for `GET`

The provider of each kind can be chosen in the configuration. OpenAI is the default for speech and images.

### POST /api/v1/multimodal/vision/analyze

Analyze an image using the AI client's vision capability.

**Body Limit**: 20MB

| Field | Type | Description |
|-------|------|-------------|
| `imageBase64` | string | Base64-encoded image data |
| `mimeType` | string | `image/jpeg`, `image/png`, `image/gif`, or `image/webp` |
| `prompt` | string? | Optional analysis prompt (max 4096 chars) |

**Response**:

| Field | Type | Description |
|-------|------|-------------|
| `description` | string | AI-generated image description |
| `labels` | string[] | Extracted labels |
| `confidence` | number? | Confidence, 0-1 |
| `durationMs` | number | Processing time |

### POST /api/v1/multimodal/audio/transcribe

Transcribe audio, by default with OpenAI Whisper.

**Body Limit**: 20MB

| Field | Type | Description |
|-------|------|-------------|
| `audioBase64` | string | Base64-encoded audio data |
| `format` | string? | Audio format: `ogg`, `mp3`, `wav`, `webm`, `m4a`, `flac` (default: `ogg`) |
| `language` | string? | Optional language hint |

`422` if the audio is too short, and for `wav` also if it is not 2 to 30 seconds long, too quiet or clipped.

**Response**:

| Field | Type | Description |
|-------|------|-------------|
| `text` | string | Transcribed text |
| `language` | string? | Detected language |
| `durationMs` | number | Processing time |

### POST /api/v1/multimodal/audio/speak

Synthesize speech, by default with OpenAI TTS.

| Field | Type | Description |
|-------|------|-------------|
| `text` | string | Text to synthesize (max 4096 chars) |
| `voice` | string? | Voice name (default: `alloy`) |
| `model` | string? | TTS model (default: `tts-1`) |
| `responseFormat` | string? | Output format: `mp3`, `opus`, `aac`, `flac` (default: `mp3`) |

**Response**:

| Field | Type | Description |
|-------|------|-------------|
| `audioBase64` | string | Base64-encoded audio data |
| `format` | string | Audio format |
| `durationMs` | number | Processing time |

### POST /api/v1/multimodal/image/generate

Generate an image using OpenAI DALL-E.

| Field | Type | Description |
|-------|------|-------------|
| `prompt` | string | Image description (max 4000 chars) |
| `size` | string? | `1024x1024`, `1024x1792`, `1792x1024` (default: `1024x1024`) |
| `quality` | string? | `standard` or `hd` (default: `standard`) |
| `style` | string? | `vivid` or `natural` (default: `vivid`) |

**Response**:

| Field | Type | Description |
|-------|------|-------------|
| `imageUrl` | string | URL of generated image |
| `revisedPrompt` | string? | DALL-E's revised prompt |
| `durationMs` | number | Processing time |

### POST /api/v1/multimodal/haptic/trigger

Dispatch a haptic feedback pattern. The server only emits the extension hook `multimodal:haptic-triggered` with the pattern. The dashboard and the apps do not play it.

| Field | Type | Description |
|-------|------|-------------|
| `pattern` | number \| number[]? | Vibration pattern in ms — single duration or alternating on/off array (max 20 steps; at most 5000 ms together unless `multimodal.haptic.maxPatternDurationMs` is changed; default: `200`) |
| `description` | string? | Optional label for logging/extension context (max 256 chars) |

**Response**:

| Field | Type | Description |
|-------|------|-------------|
| `triggered` | boolean | Whether the trigger was dispatched |
| `patternMs` | number | Total pattern duration in ms |
| `durationMs` | number | Processing time |

### GET /api/v1/multimodal/jobs

List multimodal processing jobs.

| Query Param | Type | Description |
|-------------|------|-------------|
| `type` | string? | Filter by job type (`vision`, `stt`, `tts`, `image_gen`, `haptic`) |
| `status` | string? | Filter by status (`pending`, `running`, `completed`, `failed`) |
| `limit` | number? | Page size (default: 50 on sy-core, 20 on the gateway) |
| `offset` | number? | Pagination offset |

**Response**: `{ "jobs": [ ... ], "total": 0 }`

### GET /api/v1/multimodal/config

Get current multimodal configuration and, in `providers`, which providers are available. On sy-core `enabled` is always `false` and no provider is available.

---

### Prometheus Metrics

#### GET /metrics

Prometheus text exposition format metrics.

**Authentication**: None, but only clients in a private network get an answer. Others get `403`. Requests that come through a reverse proxy are refused too; sy-core accepts them from a proxy named in `SECUREYEOMAN_TRUSTED_PROXIES`.

**Response**: Prometheus text format with task, resource, and security metrics.

---

## WebSocket API

See [WebSocket Documentation](websocket-api.md) for real-time updates.

---

## Related Documentation

- [WebSocket API](websocket-api.md)
- [Security Model](../guides/security/security-model.md)
- [Configuration Reference](../configuration.md)