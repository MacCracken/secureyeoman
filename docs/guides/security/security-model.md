# Security Model

> Comprehensive security architecture and threat model for SecureYeoman

## Table of Contents

1. [Security Philosophy](#security-philosophy)
2. [Threat Model](#threat-model)
3. [Security Architecture](#security-architecture)
4. [Defense in Depth](#defense-in-depth)
5. [Security Controls](#security-controls)
6. [Audit and Compliance](#audit-and-compliance)
7. [Incident Response](#incident-response)

---

## Security Philosophy

SecureYeoman follows these security principles:

### 1. Security First
- Security is not an afterthought—it's a core design principle
- Every feature is evaluated for security implications
- High-risk capabilities, such as sub-agents, dynamic tools, code execution and desktop control, are off by default

### 2. Defense in Depth
- Multiple security layers prevent single points of failure
- If one control fails, others provide backup protection
- Security controls are redundant where critical

### 3. Least Privilege
- Users and processes get only minimum required permissions
- What a role does not grant is refused
- Access can be reviewed regularly ([access reviews](enterprise-security.md))

### 4. Fail Secure
- On error or uncertainty, default to the most restrictive state
- Security controls fail closed, not open
- Emergency procedures maintain security posture

### 5. Transparency and Verification
- All security-relevant actions are logged and auditable
- Cryptographic verification ensures log integrity
- Security policies are documented and reviewable

---

## Threat Model

### Threat Actors

| Actor | Capability | Motivation | Impact |
|-------|------------|------------|--------|
| **External Attackers** | High | Data theft, disruption | High |
| **Insider Threats** | Medium | Sabotage, data access | High |
| **Malicious AI Input** | High | Jailbreak, injection | Medium |
| **Supply Chain** | High | Backdoor, compromise | Critical |

### Attack Vectors

#### 1. Authentication & Authorization
- JWT token theft or manipulation
- API key leakage
- RBAC bypass attempts
- Privilege escalation

#### 2. Input Validation
- Prompt injection attacks
- Code injection via input
- Command injection in sandbox
- File system path traversal

#### 3. Data Protection
- Encryption key extraction
- Sensitive data exposure in logs
- Memory scraping attacks
- Database compromise

#### 4. Network Security
- Man-in-the-middle attacks
- DNS poisoning
- API endpoint abuse
- WebSocket hijacking

#### 5. System Integrity
- Sandbox escape attempts
- Audit log tampering
- Configuration modification
- Supply chain attacks

#### 6. Web Tools (Scraping & Search)
The web tools of the MCP service are off by default (`MCP_EXPOSE_WEB`).
- **SSRF (Server-Side Request Forgery)**: Blocked IP ranges (10.x, 172.16-31.x, 192.168.x, 127.x, 169.254.x), blocked hostnames (localhost, metadata.google.internal), `file://` protocol blocked, only `http:`/`https:` allowed
- **URL Allowlist**: When `MCP_ALLOWED_URLS` is set, only requests to listed domains (and subdomains) are permitted
- **Redirect Attacks**: Max 3 redirect hops, each hop re-validated against SSRF rules
- **Output Safety**: 500KB output cap per tool call with truncation marker to prevent memory exhaustion
- **Rate Limiting**: Web-specific rate limiter (`MCP_WEB_RATE_LIMIT`, default 10 req/min) independent of per-tool rate limiter
- **Cloud Metadata**: `169.254.169.254` and related cloud metadata endpoints explicitly blocked

#### 7. Browser Automation
- The browser tools of the MCP service are off by default (`MCP_EXPOSE_BROWSER`) and use Chromium through Playwright
- At most 3 pages are open at once (`MCP_BROWSER_MAX_PAGES`), navigation is cut off after 30 seconds (`MCP_BROWSER_TIMEOUT_MS`)

#### 8. MCP Credential Management
The TypeScript gateway stores credentials for external MCP servers encrypted. `sy-core` lists and deletes them, but cannot store or use them.
- **Encryption at Rest**: AES-256-GCM with key derived from `SECUREYEOMAN_TOKEN_SECRET` via SHA-256 + salt
- **No Value Exposure**: API only returns credential keys, never decrypted values
- **Not Passed On Yet**: The gateway starts no MCP servers itself and does not send the credentials along with its calls, so no server receives them. They are not logged
- **Tamper Detection**: GCM authentication tag validates ciphertext integrity on decrypt

---

## Security Architecture

### Security Layers

```
┌─────────────────────────────────────────────────────────┐
│                    Network Layer                        │
│  TLS │ Local Network Guard │ Rate Limit │ CORS          │
└─────────────────────────┬───────────────────────────────┘
                          │
┌─────────────────────────┴───────────────────────────────┐
│                  Application Layer                      │
│ RBAC │ JWT Auth │ Input Validation │ API Security     │
└─────────────────────────┬───────────────────────────────┘
                          │
┌─────────────────────────┴───────────────────────────────┐
│                   Execution Layer                       │
│ Sandbox │ Encryption │ Audit Chain │ Resource Limits   │
└─────────────────────────────────────────────────────────┘
```

### Core Security Components

#### 1. Authentication System

- **Access and refresh tokens** (JWT): on `sy-core` an access token is valid for 15 minutes and a refresh token for 7 days, on the TypeScript gateway for 1 hour and 24 hours by default (`gateway.auth`). With "Remember me" it is 1 hour and 30 days on both. Logging out revokes the access token, and on `sy-core` the refresh token too.
- **API keys** for programs, with a role of their own. They are stored as hashes and can be revoked.
- **RBAC**: every route needs a permission; a role is a set of permissions.
- **Client certificates** (mTLS) on the TypeScript gateway, when it serves TLS itself.

#### 2. Encryption

- **In transit**: Caddy in the container, or your own reverse proxy; the TypeScript gateway can serve TLS itself. See [TLS / HTTPS Certificates](tls-certificates.md).
- **At rest**: only what [Encryption at Rest](#encryption-at-rest) lists. Everything else is as safe as the database and the disk it is on.

#### 3. Audit System

- Every entry is signed with HMAC-SHA256 and holds the hash of the one before it, so changed, removed or reordered entries are found.
- The chain can be verified at any time.

---

## Defense in Depth

### Layer 1: Network Security

#### TLS

See [TLS / HTTPS Certificates](tls-certificates.md).

#### Rate Limiting

See [Rate Limiting](rate-limiting.md).

#### Local Network Guard

By default the server rejects all requests from non-private IP addresses with `403`. Permitted ranges are RFC 1918 (`10.x`, `172.16–31.x`, `192.168.x`) and loopback (`127.0.0.1`, `::1`); `sy-core` also permits link-local addresses and IPv6 unique local addresses (`fc00::/7`). IPv6-mapped IPv4 addresses (`::ffff:x.x.x.x`) are unwrapped before the range check.

To allow access from public/routable IPs, set `SECUREYEOMAN_ALLOW_REMOTE_ACCESS=true`. The TypeScript gateway also takes `gateway.allowRemoteAccess: true` from its config file.

> **Never allow remote access without TLS.** Accepting credentials over plain HTTP on a public network exposes session tokens to interception.

#### HTTP Security Headers

The server sets the following headers on every response:

| Header | Value | Purpose |
|--------|-------|---------|
| `X-Content-Type-Options` | `nosniff` | Prevents MIME-type sniffing |
| `X-Frame-Options` | `DENY` | Prevents clickjacking via iframes |
| `X-XSS-Protection` | `0` | Disables legacy XSS auditor (CSP supersedes) |
| `Referrer-Policy` | `strict-origin-when-cross-origin` | Limits referrer leakage to third parties |
| `Permissions-Policy` | `camera=(), microphone=(self), geolocation=()` | Disables camera and geolocation; only the dashboard may record voice (`microphone=()` on `sy-core`'s API answers) |
| `Content-Security-Policy` | Own files only; scripts need a nonce | Limits what a page can load and run |
| `Strict-Transport-Security` | `sy-core`: `max-age=31536000; includeSubDomains`. Gateway: `max-age=63072000; includeSubDomains; preload`, only when it serves TLS itself | HSTS |

They are not configurable.

#### CORS Policy

The allowed origins come from `SECUREYEOMAN_CORS_ORIGINS` (comma-separated):
- **Wildcard origins** (`*`): `sy-core` ignores them with a warning. On the TypeScript gateway `Access-Control-Allow-Origin: *` is set, but `Access-Control-Allow-Credentials` is **never** set (per the Fetch spec, browsers reject credentialed requests with wildcard origins)
- **Explicit origins**: The request origin is reflected back with `Access-Control-Allow-Credentials: true`
- **Unlisted origins**: No `Access-Control-Allow-Origin` header is set — the browser blocks the request

#### WebSocket Channel Authorization

WebSocket connections are authenticated with an access token, which the client offers as the subprotocol `token.<jwt>`. The user's role is then used to enforce RBAC on channel subscriptions:

| Channel | RBAC Resource | RBAC Action |
|---------|--------------|-------------|
| `metrics` | `metrics` | `read` |
| `tasks` | `tasks` | `read` |
| `audit` | `audit` | `read` |
| `security` | `security_events` | `read` |
| `proactive` | `proactive` | `read` |
| `workflows` | `workflows` | `read` |
| `soul` | `soul` | `read` |
| `group_chat` | `integrations` | `read` |
| `notifications` | `notifications` | `read` |
| `video_stream` | `capture.screen` | `capture` |
| `gpu` | `ai` | `read` |
| `excalidraw` | `brain` | `read` |

Unauthorized channels are silently skipped during subscription. A ping every 30 seconds finds connections that no longer answer; they are closed after 60 seconds. At the same time the server looks at the account again: a connection is closed with `4401` when its token was revoked, the account is gone or its role has changed.

### Layer 1.5: XSS Protection

The dashboard shows chat messages, names and other text as text: React escapes it, and Markdown is rendered without raw HTML. Where the dashboard does insert HTML or SVG, for example diagrams, it is cleaned with [DOMPurify](https://github.com/cure53/DOMPurify) first.

### Layer 2: Application Security

#### Input Validation

`sy-core` limits the size of requests and checks the fields of each request. The TypeScript gateway also checks chat messages:

1. Size (`security.inputValidation.maxInputLength`, default 100,000 characters)
2. Unicode normalization; invisible control characters are removed
3. Injection patterns, see [AI Governance](ai-governance.md#prompt-security)

#### RBAC Enforcement

Role permission matrix (see [ADR 002: Security Architecture](../../adr/002-security-architecture.md)):

| Resource       | admin | operator | auditor | viewer |
|----------------|:-----:|:--------:|:-------:|:------:|
| `tasks`        | ✓ all | read/write/execute/cancel | read | read |
| `integrations` | ✓ all | read/write/delete/test | — | read |
| `metrics`      | ✓ all | read | read | read |
| `logs`         | ✓ all | read | read/export | — |
| `audit`        | ✓ all | — | read/export/verify | — |
| `security_events` | ✓ all | — | read | — |
| `reports`      | ✓ all | read/write | read/write | read |
| `soul`         | ✓ all | read/write | — | read |
| `spirit`       | ✓ all | read/write | — | read |
| `brain`        | ✓ all | read/write | — | read |
| `comms`        | ✓ all | read/write | — | — |
| `model`        | ✓ all | read/write | — | read |
| `mcp`          | ✓ all | read/write/execute | — | read (gateway only) |
| `dashboards`   | ✓ all | read/write | — | read |
| `workspaces`   | ✓ all | read/write | — | read |
| `experiments`  | ✓ all | read/write | — | — |
| `marketplace`  | ✓ all | read/write | — | read |
| `multimodal`   | ✓ all | read/write | — | — |
| `chat`         | ✓ all | read/write/execute | — | read |
| `execution`    | ✓ all | read/write/execute | read | — |
| `agents`       | ✓ all | read/write | read | — |
| `proactive`    | ✓ all | read/write | read | — |
| `browser`      | ✓ all | read/write | read | — |
| `extensions`   | ✓ all | read/write | — | — |
| `responsible_ai` | ✓ all | read/write | read | — |
| `workflows`    | ✓ all | read/write (`sy-core` only) | — | — |
| `risk`         | ✓ all | — | read (`sy-core` only) | — |
| `auth`         | ✓ all | read (gateway only) | — | — |
| `capture.screen` | ✓ all | capture/configure/review (gateway only) | review | — |
| `capture.camera` | ✓ all | capture (gateway only) | review | — |
| `voice`        | ✓ all | listen/tts | — | — |

**Notes:**
- There is also a `service` role for the MCP service. The TypeScript gateway has three more roles: Capture Operator, Security Auditor and Voice Operator.
- `auth:write` (create/delete API keys, manage roles and assignments) is **admin-only**. On `sy-core` so is everything else under `auth`; a user's own session and notification settings need no permission.
- Resources that are not in the table, and routes without a permission, are **admin-only**.
- mTLS clients of the TypeScript gateway use the role assigned to the name in their certificate, or `operator` when there is none.
- Built-in roles cannot be changed. Custom roles are made in the dashboard (Administration > Roles), with `secureyeoman role`, or with `/api/v1/auth/roles` and `/api/v1/auth/assignments`.

### Layer 3: Execution Security

#### Sandboxing

The TypeScript gateway has a sandbox for the tasks of its task executor, but **nothing runs in it yet**: as shipped, the gateway only runs tasks that ask the assistant, in the gateway itself, and refuses all others. Code execution and dynamic tools do not use the sandbox.

Which technology it uses depends on the host: Landlock, gVisor, Firecracker or WebAssembly on Linux, `sandbox-exec` or WebAssembly on macOS. Where none works, tasks would run **without isolation**, and the log says so at start. If you name a technology in the config and it does not work on the host, every task is refused instead. [security.sandbox](../../configuration.md#securitysandbox) lists the technologies, what each one needs, and the limits for memory, CPU, files and network.

`sy-core` has no sandbox: it runs neither tasks nor code. `sy-edge` runs commands in a sandbox of its own.

#### Encryption at Rest

| Data | TypeScript gateway | `sy-core` |
|------|--------------------|-----------|
| Encrypted config file (`.enc.yaml`) | AES-256-GCM, key derived with scrypt | Not supported |
| OAuth tokens, SSO client secrets, MCP server credentials | AES-256-GCM | Not stored |
| Secrets set in the dashboard | In the system keyring, see [Secrets Management](secrets-management.md) | Not encrypted |
| Integration credentials | Not encrypted | Not encrypted |
| Audit log, conversations, memories | Not encrypted | Not encrypted |

---

## Security Controls

### 1. Authentication Controls

| Control | Implementation | Risk Mitigated |
|---------|----------------|----------------|
| **JWT with Rotation** | Short-lived access tokens + refresh tokens | Token theft, replay attacks |
| **API Key Management** | Random keys stored as hashes, role per key, revocation | API abuse, credential leakage |
| **mTLS Client Certs** | Client certificate CN extraction, CA validation (TypeScript gateway) | Zero-trust environments, machine-to-machine auth |
| **Login Lockout** | Failed logins are limited per address, see [Rate Limiting](rate-limiting.md) | Password guessing |
| **Session Management** | Short token lifetimes, revocation on logout | Session hijacking |

### 1.1 CSRF: Not Applicable (Bearer-Token API)

Cross-Site Request Forgery (CSRF) protection is **not required** for the SecureYeoman REST API. The API uses HTTP Bearer tokens (`Authorization: Bearer <jwt>`) and API keys (`X-API-Key: <key>`) exclusively — no session cookies are used.

**Why CSRF does not apply:** CSRF exploits the browser's automatic attachment of cookies to cross-origin requests. Since SecureYeoman's authentication credentials are stored in browser memory/localStorage (not cookies) and cannot be added to cross-origin requests without a CORS preflight, the CSRF attack vector is absent.

**CORS** restricts which origins can make requests with custom headers, providing the appropriate protection.

**Important:** If session cookies are ever introduced (e.g., SSO refresh tokens, persistent login), CSRF protection MUST be added at that point. See [ADR 002: Security Architecture](../../adr/002-security-architecture.md) for the full analysis and requirements.

### 2. Authorization Controls

| Control | Implementation | Risk Mitigated |
|---------|----------------|----------------|
| **RBAC** | Role-based permissions | Privilege escalation |
| **Resource Scoping** | Permissions tied to specific resources | Unauthorized access |
| **Audit Logging** | Refused requests and changes are logged | Accountability |

### 2.1 Capture Permissions

Screen capture and desktop control are high-risk. They exist on the TypeScript gateway only (`sy-core` answers 501), and are off until the policy flags `allowDesktopControl` and, for the camera, `allowCamera` are turned on.

| Resource | What it covers |
|----------|----------------|
| `capture.screen` | Screenshots, window list, mouse and keyboard |
| `capture.camera` | Camera |
| `capture.clipboard` | Clipboard. Only administrators and the role Capture Operator have it |

| Action | What it allows |
|--------|----------------|
| `capture` | Take a capture |
| `stream` | Stream live |
| `configure` | Control the desktop, change settings |
| `review` | Look at captured data |

1. **Deny by Default** - No capture without the permission
2. **Role Isolation** - The viewer role has no capture access. On `sy-core` only administrators have it; auditors have `review`
3. **Audit Trail** - Captures and desktop actions are recorded

### 3. Input Validation Controls

| Control | Implementation | Risk Mitigated |
|---------|----------------|----------------|
| **Size Limits** | Max input size validation | DoS attacks, memory exhaustion |
| **Encoding Checks** | Unicode normalization (TypeScript gateway) | Encoding bypass attacks |
| **Injection Detection** | Pattern matching for malicious input (TypeScript gateway) | Code injection, XSS |
| **Content Policy** | [Content guardrails](content-guardrails.md) on responses | Inappropriate content |

### 4. Execution Controls

| Control | Implementation | Risk Mitigated |
|---------|----------------|----------------|
| **Sandboxing** | Isolated execution of tasks (TypeScript gateway; [nothing uses it yet](#sandboxing)) | System compromise |
| **Resource Limits** | Time limits for code; memory and file size limits of the sandbox | Resource exhaustion |
| **Filesystem Restrictions** | Allowed paths of the sandbox; `MCP_ALLOWED_PATHS` for the file tools of the MCP service | File system access |
| **Network Restrictions** | `networkAllowed` of the sandbox; `MCP_ALLOWED_URLS` for the web tools | Data exfiltration |

### 5. Data Protection Controls

| Control | Implementation | Risk Mitigated |
|---------|----------------|----------------|
| **Encryption at Rest** | AES-256-GCM for [some data](#encryption-at-rest) | Data theft |
| **Encryption in Transit** | TLS at the proxy | Man-in-the-middle attacks |
| **Key Management** | System keyring and rotation (TypeScript gateway) | Key compromise |
| **Secret Redaction** | Automatic log sanitization | Credential leakage |

---

## Audit and Compliance

### Audit Trail Design

#### Cryptographic Chain
```typescript
interface AuditEntry {
  id: string; // UUID v7 (time-sortable)
  correlationId?: string; // Links entries of one request
  event: string; // Event type
  level: string; // trace, debug, info, warn, error or security
  message: string; // Human-readable message
  userId?: string; // User who performed the action
  taskId?: string;
  metadata?: Record<string, unknown>; // Structured data
  timestamp: number; // Unix timestamp in milliseconds

  integrity: {
    version: string;
    signature: string; // HMAC-SHA256 with the signing key
    previousEntryHash: string; // Hash of the entry before, 64 zeros for the first
  };
}
```

`sy-core` also signs the position of the entry in the chain (`sequence`).

#### Verification Process

Verification reads the entries in order. For each it computes the hash and the signature again and compares `previousEntryHash` with the hash of the entry before. It names the first entry that does not fit.

```bash
curl -X POST -H "Authorization: Bearer $TOKEN" http://localhost:18789/api/v1/audit/verify
```

In the dashboard: Security > Overview, or Administration > General, **Audit Chain**.

### Compliance Considerations

| Standard | Relevance | Implementation |
|-----------|------------|----------------|
| **SOC 2** | High | Audit logging, access controls, security monitoring |
| **GDPR** | Medium | Data retention, right to deletion, encryption |
| **HIPAA** | Low (unless healthcare) | Audit trails, encryption, access controls |
| **PCI DSS** | Low (unless payments) | Not typically applicable |

### Data Retention

Audit entries are kept until you delete old ones: Administration > General, **Log Retention**, or `POST /api/v1/audit/retention`.

---

## Incident Response

This chapter is a starting point for your own procedure. SecureYeoman carries out none of the steps by itself; it sends [notifications](../platform-features/notifications.md) and keeps the audit log.

### Incident Classification

| Severity | Response Time | Escalation |
|----------|---------------|------------|
| **Critical** | 5 minutes | Immediate admin notification |
| **High** | 30 minutes | Security team notification |
| **Medium** | 4 hours | Shift lead notification |
| **Low** | 24 hours | Documentation only |

### Incident Types

#### Security Incidents
1. **Authentication Breach**
   - Unauthorized access detected
   - Immediate account lockout
   - Password reset for affected users
   - Investigation of access patterns

2. **Sandbox Escape**
   - Detected resource limit violation
   - Immediate task termination
   - System isolation and forensics
   - Security patch deployment

3. **Data Exposure**
   - Sensitive data in logs or responses
   - Immediate log redaction
   - Key rotation if necessary
   - Impact assessment

4. **Audit Chain Compromise**
   - Chain verification failure
   - Immediate system halt
   - Forensic snapshot creation
   - Chain reconstruction

### Response Procedures

#### Immediate Response (0-5 minutes)
```typescript
const immediateResponse = {
  contain: "Isolate affected systems",
  assess: "Determine impact scope",
  notify: "Alert security team and admins",
  document: "Create initial incident report"
};
```

#### Investigation (5-30 minutes)
```typescript
const investigation = {
  preserve: "Collect forensic evidence",
  analyze: "Review logs and audit trails",
  identify: "Determine root cause",
  assess: "Evaluate data and system impact"
};
```

#### Recovery (30 minutes - 4 hours)
```typescript
const recovery = {
  remediate: "Patch vulnerabilities",
  restore: "Recover from backups if needed",
  verify: "Confirm system integrity",
  monitor: "Enhanced monitoring post-incident"
};
```

#### Post-Incident (4 hours+)
```typescript
const postIncident = {
  review: "Analyze response effectiveness",
  improve: "Update procedures and controls",
  train: "Educate team on lessons learned",
  report: "Document for compliance and improvement"
};
```

---

## Code Execution Sandboxing

### Runtime Isolation

Code execution is a feature of the TypeScript gateway (`sy-core` answers 501). `execution.enabled: true` (off by default) runs user- and AI-written code in a child process of the gateway, with the rights of the user that the gateway runs as. The technologies of `security.sandbox` and their limits **do not apply** to it. It is protected by:

- **Approval**: unless `execution.approvalPolicy` is `none`, code needs an approval first, see [Approval Policies](#approval-policies)
- **Time limit**: the process is killed when its time is up
- **Environment**: the process receives only `PATH`, `HOME`, the locale and similar variables, no API keys
- **Pattern check**: obviously dangerous code is rejected. This stops accidents, not an attacker

The code can read every file that the gateway can read. Enable it only where the gateway itself is confined, for example in a container.

[security.sandbox](../../configuration.md#securitysandbox) lists the sandbox technologies, what each one needs, and what happens on a host that has none.

### Secrets Filtering

All code execution output passes through a secrets filter before it is stored or sent:

- It replaces the values of environment variables of the gateway named `SECUREYEOMAN_*`, `*_API_KEY`, `*_SECRET`, `*_PASSWORD` or `*_TOKEN` with `[REDACTED]`
- `execution.secretPatterns` adds patterns for more names
- It works line by line: a secret that is encoded or split over lines gets through

### Approval Policies

| Configuration | Behavior |
|---------------|----------|
| `enabled: false` (default) | Code is not run. |
| `approvalPolicy: first-time` (default) | A runtime that the user has not used before needs an approval. |
| `approvalPolicy: always` | Every run needs an approval of this very code. |
| `approvalPolicy: none` | Code runs without asking. For trusted/automated environments only. |

> A request that needs an approval is answered with `pending_approval` and an `approvalId`. Someone with the permission `execution:write` approves it, then the same user sends the request again and the code runs. An approval is used up by one run and is void 24 hours after it was asked for.

Every run is recorded in the audit chain with runtime, exit code and duration, and so is every approval.

---

## Security Policy Dashboard

Administration > Security has toggles to enable or disable high-risk system capabilities, among them:

| Toggle | Config Field | Default | Description |
|--------|--------------|---------|-------------|
| **Sub-Agent Delegation** | `allowSubAgents` | `false` | Enable/disable the entire sub-agent delegation system |
| **A2A Networks** | `allowA2A` | `false` | Allow agent-to-agent networking (nested under Sub-Agent Delegation) |
| **Lifecycle Extensions** | `allowExtensions` | `false` | Allow lifecycle extension hooks for custom logic injection |
| **Code Execution** | `allowExecution` | `true` on the gateway, `false` on `sy-core` | Allow running code on the host: code execution (Python, Node.js, shell), which also needs `execution.enabled`, and the commands of the editor's terminal |

All toggles are managed via the Security Policy API (`GET/PATCH /api/v1/security/policy`) and stored in the database. They take effect without a restart, except for Prompt Guard, Response Guard and the block list of the content guardrails on the gateway. Settings that a server does not have show "Not available on this server".

**Note**: A2A networking requires sub-agent delegation to be enabled (nested dependency).

---

## A2A Trust Model

### Trust Levels

Every A2A peer has a trust level. A peer that you add or discover starts as **untrusted**; an administrator can raise it to **verified** or **trusted** (Agents > A2A Network, or `PUT /api/v1/a2a/peers/<id>/trust`).

> The level is a label. It does not change what a peer can do.

### Messages

- Messages to a peer are sent as plain JSON over HTTP(S). They are neither encrypted nor signed by SecureYeoman: use `https://` addresses for peers
- SecureYeoman does not carry out tasks that peers delegate to it
- Changes to peers and delegations that are sent are recorded in the audit chain

See [A2A Delegation](../enterprise/a2a-delegation.md).

---

## Security Best Practices

### For Users

1. **Use Strong Authentication**
   - Complex passwords
   - Regular password rotation

2. **Practice Good Security Hygiene**
   - Regular security log review
   - Keep software updated
   - Follow principle of least privilege

3. **Monitor System Activity**
   - Review audit logs regularly
   - Set up security alerts
   - Investigate unusual activity

### For Developers

1. **Secure Development Practices**
   - Input validation and sanitization
   - Error handling without information leakage
   - Secure dependency management

2. **Code Security**
   - Regular security reviews
   - Static and dynamic analysis
   - Security testing in CI/CD

3. **Documentation**
   - Security considerations documented
   - Threat models reviewed
   - Incident procedures updated

---

## Kubernetes Security

When deployed on Kubernetes, additional security controls are applied:

### Pod Security

- **Non-root execution**: All pods run as non-root users (UID 1001 for core, UID 1000 for MCP)
- **Read-only root filesystem**: Writable paths limited to `/tmp` and, for core, its data directory
- **Capability dropping**: All Linux capabilities dropped (`capabilities.drop: ["ALL"]`)
- **Privilege escalation**: Blocked (`allowPrivilegeEscalation: false`)
- **Seccomp profile**: `RuntimeDefault` applied to all pods

### Network Policies

With `networkPolicy.enabled: true` (off by default), these rules apply:

| Service | Ingress From | Egress To |
|---------|-------------|-----------|
| Core | MCP, Ingress Controller, Prometheus when monitoring is enabled | Database, MCP, any address on :443, DNS |
| MCP | Core, Ingress Controller | Core only, DNS |

### Secrets Management

- **Default**: Kubernetes Secrets (base64-encoded, suitable for sealed-secrets)
- **Production**: ExternalSecret CRD integration with AWS Secrets Manager, GCP Secret Manager, or Azure Key Vault
- Secrets are never stored in values files; use `--set` flags or external secret operators

### TLS

- Ingress TLS termination via cert-manager (Let's Encrypt or custom CA)
- Internal service-to-service communication is plaintext within the cluster network (standard for K8s)

---

## Secrets Hygiene

- **Log redaction** — the TypeScript gateway replaces `password`, `secret`, `token`, `apiKey`, `authorization`, `cookie` and related fields in its log with `[REDACTED]`.
- **SSO provider endpoints** — answers never contain the `clientSecret`.
- **MCP credential list endpoint** — returns only key names, never values.
- **Integration API responses** — credentials such as bot tokens and webhook secrets are masked.
- **SSO sign-in** — no tokens in URLs: the callback works with a single-use code.

### Accepted Risks

#### Integration Credentials At-Rest

Platform credentials (Telegram bot tokens, Discord tokens, GitHub PATs, Jira API tokens, etc.) are stored as plaintext in the `config` JSONB column of the `integrations` table. API responses are masked, but the database column is unencrypted. Protect the database and its backups accordingly.

#### Dependencies

[Dependency Watch](../../development/dependency-watch.md) lists the third-party packages with known advisories that are accepted for now, why they do not apply, and what they wait for.

---

## Related Documentation

- [API Security](../../api/rest-api.md#authentication)
- [Architecture Overview](../../development/architecture.md)
- [Configuration Reference](../../configuration.md)
- [Kubernetes Deployment Guide](../deployment/kubernetes-deployment.md)

---

*This security model is continuously updated as new threats emerge and security controls evolve.*