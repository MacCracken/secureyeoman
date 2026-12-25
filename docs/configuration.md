# Configuration Reference

> All YAML configuration fields, environment variables, and CLI flags for SecureYeoman

---

## Configuration Loading Order

Settings are resolved in this order (later overrides earlier):

1. Built-in defaults
2. YAML config file
3. Environment variables
4. CLI flags

### Config File Search Paths

If no `--config` flag is given, the system searches these paths in order:

1. `./secureyeoman.yaml`
2. `./secureyeoman.yml`
3. `./config/secureyeoman.yaml`
4. `~/.secureyeoman/config.yaml`
5. `/etc/secureyeoman/config.yaml`

---

## CLI Flags

```
secureyeoman [options]

Options:
  -p, --port <number>           Gateway port (default: 18789)
  -H, --host <string>           Gateway bind address (default: 127.0.0.1)
  -c, --config <path>           Path to YAML config file
  -l, --log-level <level>       Log level: trace|debug|info|warn|error
      --tls                     Enable TLS (auto-generates dev certs if needed)
      --dashboard-dist <path>   Path to pre-built dashboard SPA dist directory
                                (overrides env SECUREYEOMAN_DASHBOARD_DIST and
                                 the built-in path resolution order)
  -v, --version                 Show version number
  -h, --help                    Show help
```

Examples:

```bash
secureyeoman                           # Start with defaults
secureyeoman --port 3001               # Custom port
secureyeoman --config secureyeoman.yaml      # Custom config file
secureyeoman --log-level debug         # Verbose logging
```

---

## YAML Configuration

### Complete Example

```yaml
version: "1.0"

core:
  name: "SecureYeoman"
  environment: development       # development | staging | production
  logLevel: info                 # trace | debug | info | warn | error
  workspace: ~/.secureyeoman/workspace
  dataDir: ~/.secureyeoman/data

security:
  rbac:
    enabled: true
    defaultRole: viewer          # admin | operator | auditor | viewer

  encryption:
    enabled: true
    algorithm: aes-256-gcm
    keyEnv: SECUREYEOMAN_ENCRYPTION_KEY

  sandbox:
    enabled: true
    technology: auto             # see security.sandbox below for the technologies
    allowedReadPaths: []
    allowedWritePaths: []
    maxMemoryMb: 1024            # max 4096
    maxCpuPercent: 50            # max 100
    maxFileSizeMb: 100           # max 10240
    networkAllowed: true
    credentialProxy:
      enabled: false             # Enable outbound credential proxy for sandboxed processes
      credentials: []            # List of {host, headerName, headerValue} rules
      allowedHosts: []           # Additional allowed outbound hostnames (credential hosts are always allowed)
      requestTimeoutMs: 10000    # Proxy forwarding timeout (max 60000 ms)

  rateLimiting:
    enabled: true
    defaultWindowMs: 60000       # max 3600000 (1 hour)
    defaultMaxRequests: 100      # max 10000
    # Login-specific rate limit — applied per source IP on POST /auth/login
    authLoginMaxAttempts: 5      # max attempts before IP is blocked (default: 5)
    authLoginWindowMs: 900000    # sliding window in ms (default: 900000 = 15 min)
    redisUrl: redis://localhost:6379  # optional — enables distributed rate limiting
    redisPrefix: secureyeoman:rl       # optional — Redis key prefix (max 64 chars)

  inputValidation:
    maxInputLength: 100000
    maxFileSize: 10485760        # bytes, max 100 MB
    enableInjectionDetection: true

  secretBackend: auto            # auto | keyring | env | file | vault

  vault:                         # Only read when secretBackend: vault
    address: https://vault.example.com
    mount: secret                # KV v2 mount path
    namespace: ""                # Vault Enterprise namespace (optional)
    roleIdEnv: VAULT_ROLE_ID     # AppRole role_id env var
    secretIdEnv: VAULT_SECRET_ID # AppRole secret_id env var
    tokenEnv: VAULT_TOKEN        # Static token env var (alternative to AppRole)
    fallback: false              # Fall back to 'auto' backend if Vault is unreachable

  # Feature policy toggles (managed via Security Settings in the dashboard)
  allowSubAgents: false
  allowA2A: false
  allowSwarms: false
  allowExtensions: false
  allowMultimodal: false
  allowExecution: true
  allowNetworkTools: false       # Phase 46: Network Evaluation & Protection MCP tools
  allowNetBoxWrite: false        # Phase 46: Allow NetBox write operations
  allowTwingate: false           # Phase 45: Twingate zero-trust MCP proxy
  allowOrgIntent: false          # Phase 48: Organizational Intent system
  allowIntentEditor: false       # Phase 48.6: Full field-level intent editor (developer preview)

  # Sub-agent security policy
  allowBinaryAgents: false       # allow 'binary' profile type (spawn external processes)

  rotation:
    enabled: false
    checkIntervalMs: 3600000
    warningDaysBeforeExpiry: 7
    tokenRotationIntervalDays: 30
    signingKeyRotationIntervalDays: 90

logging:
  level: info
  format: json                   # json | pretty

  output:
    - type: file
      path: ./logs/app.log
      rotation: daily            # hourly | daily | weekly
      retention: 30d
      maxSize: 100MB

    - type: stdout
      format: pretty

  audit:
    enabled: true
    chainVerification: hourly    # hourly | daily | never
    signingKeyEnv: SECUREYEOMAN_SIGNING_KEY

metrics:
  enabled: true
  export:
    prometheus:
      enabled: false
      port: 9090
      path: /metrics
    websocket:
      enabled: true
      port: 18790
      updateIntervalMs: 1000
  retention:
    rawDataHours: 24
    aggregatedDataDays: 30

gateway:
  host: 127.0.0.1
  port: 18789
  tls:
    enabled: false
    certPath: /path/to/cert.pem
    keyPath: /path/to/key.pem
    caPath: /path/to/ca.pem
    autoGenerate: false          # Auto-generate self-signed dev certs when enabled=true and no cert files exist
  cors:
    enabled: true
    origins:
      - http://localhost:3000
  auth:
    tokenSecret: SECUREYEOMAN_TOKEN_SECRET
    tokenExpirySeconds: 3600           # max 86400 (1 day)
    refreshTokenExpirySeconds: 86400   # max 604800 (1 week)
    adminPasswordEnv: SECUREYEOMAN_ADMIN_PASSWORD

model:
  provider: anthropic            # anthropic | openai | gemini | ollama | opencode
  model: claude-sonnet-4-6
  apiKeyEnv: ANTHROPIC_API_KEY
  baseUrl: ""                    # optional override
  maxTokens: 16384               # max 200000
  temperature: 0.7               # 0.0 - 2.0
  maxRequestsPerMinute: 60       # max 1000
  maxTokensPerDay: null          # optional limit
  requestTimeoutMs: 120000       # max 300000 (5 min)
  maxRetries: 3                  # max 10
  retryDelayMs: 1000
  fallbacks:                     # up to 5 fallback models (tried on 429/502/503)
    - provider: openai
      model: gpt-4o
      apiKeyEnv: OPENAI_API_KEY
    - provider: gemini
      model: gemini-2.0-flash
      apiKeyEnv: GOOGLE_GENERATIVE_AI_API_KEY

soul:
  enabled: true
  learningMode:
    - user_authored              # user_authored | ai_proposed | autonomous
  maxSkills: 50                  # max 200
  maxPromptTokens: 4096          # max 32000

heartbeat:
  enabled: true
  intervalMs: 60000              # check every 60 seconds
  checks:
    - name: system_health
      type: system_health
      enabled: true
    - name: memory_status
      type: memory_status
      enabled: true
    - name: log_anomalies
      type: log_anomalies
      enabled: true

brain:
  maxContentLength: 4096           # Max characters per memory/knowledge content
  importanceFloor: 0.05            # Auto-prune memories below this importance
  vector:
    enabled: false                 # Semantic search; the released binary needs provider api and qdrant, chroma or agnos
    provider: local                # local (python3 with sentence-transformers) | api
    backend: faiss                 # faiss | qdrant | chroma | agnos
    similarityThreshold: 0.7      # 0.0 - 1.0
    maxResults: 10                 # max results per query
    local:
      model: all-MiniLM-L6-v2     # sentence-transformers model
    api:
      provider: openai             # openai | gemini | ollama | hoosh
      model: text-embedding-3-small  # with gemini or ollama this default means gemini-embedding-001 or nomic-embed-text
      # baseUrl: http://localhost:11434
    faiss:
      persistDir: ~/.secureyeoman/vector/faiss
    qdrant:
      url: http://localhost:6333
      collection: secureyeoman_memories
    chroma:
      url: http://localhost:8000
      collection: secureyeoman_memories

delegation:
  enabled: true
  maxDepth: 3                        # Max recursive delegation depth
  defaultTimeout: 300000             # 5 minutes per delegation
  maxConcurrent: 5                   # Max simultaneous sub-agents
  tokenBudget:
    default: 50000                   # Default per sub-agent
    max: 200000                      # Hard cap per sub-agent
  context:
    sealOnComplete: true             # Seal sub-agent conversation on completion
    brainWriteScope: delegated       # 'delegated' (tagged) or 'shared' (full access)

conversation:
  history:
    compression:
      enabled: false               # Not used yet; the chat shortens long conversations by itself
      tiers:
        messagePct: 50             # % of token budget for recent messages
        topicPct: 30               # % for topic summaries
        bulkPct: 20                # % for bulk summaries
      maxMessageChars: 100000      # Max chars before compression triggers
      topicSummaryTokens: 200      # Target tokens per topic summary
      bulkSummaryTokens: 300       # Target tokens per bulk summary
      bulkMergeSize: 5             # Topics to merge into one bulk
      topicBoundary:
        keywords:                  # Keywords that trigger topic boundary
          - new topic
          - "let's move on"
          - moving on
          - switching to
        silenceMinutes: 15         # Minutes of silence = new topic
        tokenThreshold: 2000       # Tokens before forced topic boundary
      model: null                  # LLM model for summaries (null = default)

extensions:
  enabled: false                   # Enable lifecycle extension hooks
  directory: ./extensions          # User extension directory
  allowWebhooks: false             # Allow outbound webhook dispatch
  webhookTimeout: 5000             # Webhook request timeout in ms
  maxHooksPerPoint: 10             # Max registered handlers per hook point (max 50)

execution:
  enabled: false                   # Enable code execution (not sandboxed, see below)
  allowedRuntimes:
    - python
    - node
    - shell
  sessionTimeout: 1800000          # Session idle timeout in ms (30 minutes)
  maxConcurrent: 5                 # Max concurrent execution sessions
  approvalPolicy: first-time       # none | first-time | always
  secretPatterns: []               # Additional secret patterns for output filtering

a2a:
  enabled: false                   # Enable Agent-to-Agent protocol
  discoveryMethod: manual          # manual | mdns | hybrid
  trustedPeers: []                 # Pre-trusted peer agent IDs
  port: 18790                      # A2A protocol listener port
  maxPeers: 20                     # Maximum number of connected peers

externalBrain:
  enabled: false
  provider: obsidian             # obsidian | git_repo | filesystem
  path: ~/Repos/second-brain
  subdir: "30 - Resources/FRIDAY"
  syncIntervalMs: 0              # 0 = manual sync only
  syncMemories: true
  syncKnowledge: true
  includeFrontmatter: true
  tagPrefix: "secureyeoman/"

intent:
  filePath: ""                   # Optional: path to an OrgIntent JSON file to seed on startup
  signalRefreshIntervalMs: 60000 # How often to re-evaluate monitored signals (min 5000 ms)

storage:
  backend: auto                  # auto | pg | sqlite
                                 # auto: uses pg when DATABASE_URL is set, sqlite otherwise
  sqlite:
    path: ~/.secureyeoman/data.db   # SQLite database path (Tier 2 lite binary / auto fallback)
```

---

## Section Details

### core

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `name` | string | `"SecureYeoman"` | Display name for the agent |
| `environment` | enum | `"development"` | `development`, `staging`, or `production` |
| `logLevel` | enum | `"info"` | `trace`, `debug`, `info`, `warn`, `error` |
| `workspace` | string | `~/.secureyeoman/workspace` | Working directory for agent operations |
| `dataDir` | string | `~/.secureyeoman/data` | SQLite database directory |

### security.rbac

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `true` | Enable role-based access control |
| `defaultRole` | enum | `"viewer"` | Default role for new users: `admin`, `operator`, `auditor`, `viewer` |

### security (policy toggles)

Policy toggles are managed via the Security Settings page in the dashboard or the `PATCH /api/v1/security/policy` API. They are stored in the database and take effect immediately without a restart.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `allowSubAgents` | boolean | `false` | Allow sub-agent delegation |
| `allowA2A` | boolean | `false` | Allow A2A networking (requires sub-agents enabled) |
| `allowBinaryAgents` | boolean | `false` | Allow `binary` sub-agent profile type (spawns external processes via JSON stdin/stdout) |
| `allowSwarms` | boolean | `false` | Allow agent swarms / multi-agent orchestration (requires sub-agents enabled) |
| `allowExtensions` | boolean | `false` | Allow lifecycle extension hooks |
| `allowExecution` | boolean | `true` | Allow the terminal of the editor, and code execution once `execution.enabled` is set too |
| `allowNetworkTools` | boolean | `false` | Enable Phase 46 Network Evaluation & Protection MCP tools |
| `allowNetBoxWrite` | boolean | `false` | Allow NetBox write operations (device/IP/VLAN mutations) within network tools |
| `allowTwingate` | boolean | `false` | Enable Phase 45 Twingate zero-trust remote MCP proxy and management tools |
| `allowOrgIntent` | boolean | `false` | Enable the Phase 48 Organizational Intent system (pipeline enforcement, signal monitoring, policy evaluation) |
| `allowIntentEditor` | boolean | `false` | Enable the full field-level intent editor in the dashboard (Settings → Security → Developers). Developer preview — gated separately from `allowOrgIntent`. |

### security.sandbox

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `true` | Enable sandboxed execution |
| `technology` | enum | `"auto"` | `auto`, `firecracker`, `gvisor`, `agnos`, `landlock`, `wasm`, `none` (also accepted: `seccomp`, `sgx`, `sev`, which refuse every task) |
| `allowedReadPaths` | string[] | `[]` | Filesystem paths allowed for reading |
| `allowedWritePaths` | string[] | `[]` | Filesystem paths allowed for writing |
| `maxMemoryMb` | number | `1024` | Memory limit in MB (max 4096) |
| `maxCpuPercent` | number | `50` | CPU usage limit (max 100). Enforced by gVisor run as root only |
| `maxFileSizeMb` | number | `100` | Max file size in MB (max 10240) |
| `networkAllowed` | boolean | `true` | Allow network access from sandbox |
| `firecracker.firecrackerPath` | string | from `PATH` | Firecracker binary |
| `firecracker.jailerPath` | string | from `PATH` | Jailer binary |
| `firecracker.kernelPath` | string | — | Guest kernel (`vmlinux`) |
| `firecracker.rootfsPath` | string | — | Guest root file system (ext4) |
| `firecracker.memorySizeMb` | number | `128` | Guest memory in MB (max 4096) |
| `firecracker.vcpuCount` | number | `1` | Virtual CPUs (max 32) |
| `firecracker.useJailer` | boolean | as root, if there is one | Start Firecracker through the jailer. Needs root |
| `firecracker.enableNetwork` | boolean | `false` | Connect the guest to the TAP device `tap0`, which you set up yourself |

These settings confine the tasks of the task executor, and nothing else. As shipped, the gateway only
runs tasks that ask the assistant. These run in the gateway itself, and all others are refused, so
nothing runs in the sandbox yet. Code execution
([execution](#execution)) and dynamic tools do not use it.

`auto` takes the strongest technology that works on the host. Where there is none, tasks run in the
gateway process **without isolation**: the log says so at start, every result carries a violation of
the type `isolation`, `GET /api/v1/sandbox/status` shows strength 0 and `GET /api/v1/sandbox/health`
is unhealthy. A technology that you name yourself is never replaced: if it does not work on the
host, every task is refused with the reason.

| Technology | Confines by | Needs |
|------------|-------------|-------|
| `firecracker` | a microVM per task | Linux, read and write access to `/dev/kvm`, `firecracker`, `mkfs.ext4` (e2fsprogs), and the kernel and root file system from `scripts/build-firecracker-rootfs.sh` |
| `gvisor` | a gVisor container per task | Linux and `runsc`. The memory and CPU limits need root and cgroups that can be changed, which most containers do not have |
| `agnos` | Landlock, with a record at daimon | AgnosticOS or `AGNOS_RUNTIME_URL`, and the needs of `landlock` |
| `landlock` | a process per task that reaches only the allowed paths | Linux 6.2 or later with Landlock on x64 or arm64, `prlimit`, and `setpriv` of util-linux 2.41 or later |
| `wasm` | a V8 isolate without files and network, in a process per task | the `isolated-vm` module, which the released single-file binaries do not contain |
| `seccomp`, `sgx`, `sev` | — | Not implemented |

`auto` also uses a container of the `sy-agnos:latest` image where Docker or Podman has that image. On
macOS it uses `wasm` where the module is installed, else `sandbox-exec`.

What a setting covers depends on the technology:

- `allowedReadPaths` and `allowedWritePaths` apply to `landlock`, `agnos`, `gvisor` and `sandbox-exec`.
  A task under another technology sees no files of the host at all.
- `networkAllowed` applies to the same four. `wasm` and `sy-agnos` never give a task the network, and
  `firecracker` does so only with `firecracker.enableNetwork`.
- `maxMemoryMb` does not apply to `firecracker`, whose guest has `firecracker.memorySizeMb`.
  `sandbox-exec` limits neither memory nor the size of files.
- Under `landlock` and `agnos` a task cannot use Unix sockets, and it cannot change the permissions,
  the owner or the times of a file, not even in an allowed path. `fs.copyFile` works there, `fs.cp`
  of Node.js does not.

A confined task runs outside the gateway process. It must not use variables or imports of the code
around it, and its result must be JSON. A Firecracker task returns its result over the serial
console, at about 25 KB per second.

### security.rateLimiting

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `true` | Enable rate limiting |
| `defaultWindowMs` | number | `60000` | Sliding window size in ms |
| `defaultMaxRequests` | number | `100` | Max requests per window |
| `redisUrl` | string | — | Redis URL for distributed rate limiting (optional) |
| `redisPrefix` | string | `"secureyeoman:rl"` | Key prefix for Redis entries (max 64 chars) |

### gateway

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `host` | string | `"127.0.0.1"` | Bind address (local-only by default) |
| `port` | number | `18789` | HTTP port (1024–65535) |
| `allowRemoteAccess` | boolean | `false` | Allow access from non-local (public/routable) IP addresses. Disabled by default — the gateway only accepts RFC 1918 private ranges and loopback. Enable when TLS is active and the gateway is reachable via a proper hostname/cert (e.g. enterprise wildcard cert). **Always pair with `tls.enabled: true`.** |
| `tls.enabled` | boolean | `false` | Enable TLS/HTTPS |
| `tls.certPath` | string | — | Path to server certificate PEM |
| `tls.keyPath` | string | — | Path to **unencrypted** server private key PEM. AWS ACM keys must be decrypted with `openssl rsa` before use. |
| `tls.caPath` | string | — | Path to CA certificate PEM (enables mTLS when set) |
| `tls.autoGenerate` | boolean | `false` | Auto-generate a self-signed CA + server certificate in `~/.secureyeoman/dev-certs/` when `tls.enabled` is `true` and no cert files exist. Equivalent to the `--tls` CLI flag. Not for production use. |
| `auth.tokenExpirySeconds` | number | `3600` | JWT access token lifetime |
| `auth.refreshTokenExpirySeconds` | number | `86400` | Refresh token lifetime |

When `tls.caPath` is provided, the server enables mutual TLS (mTLS): clients must present a certificate signed by the specified CA. The client certificate CN is used as the authenticated user identity with `operator` role.

Use the `--tls` CLI flag for development — it auto-generates a self-signed CA and server certificate in `~/.secureyeoman/dev-certs/`.

#### Security Headers

The gateway automatically sets HTTP security headers on every response (`X-Content-Type-Options`, `X-Frame-Options`, `X-XSS-Protection`, `Referrer-Policy`, `Permissions-Policy`). When TLS is enabled, `Strict-Transport-Security` (HSTS) is also set. These headers are unconditional and require no configuration.

#### CORS Credentials

When `cors.origins` contains `'*'` (wildcard), `Access-Control-Allow-Credentials` is **not** set — per the Fetch spec, browsers reject credentialed requests with wildcard origins. To use `credentials: 'include'` in your frontend, list the exact origin(s) instead of `'*'`.

### model

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `provider` | enum | `"anthropic"` | `anthropic`, `openai`, `gemini`, `ollama`, `opencode`, `lmstudio`, `localai`, `deepseek`, `mistral`, `grok` |
| `model` | string | varies | Model identifier for the chosen provider |
| `maxTokens` | number | `16384` | Max tokens per response |
| `temperature` | number | `0.7` | Sampling temperature (0.0–2.0). Not sent to Claude models that no longer take one (Opus 4.7, Sonnet 5, Haiku 5.5 and later) |
| `requestTimeoutMs` | number | `120000` | Request timeout (max 5 min) |
| `maxRetries` | number | `3` | Retry count on transient errors |
| `fallbacks` | array | `[]` | Ordered list of fallback models (max 5). Tried on rate limit (429) or provider unavailability (502/503). |

### model.fallbacks[]

Each entry in the `fallbacks` array configures an alternative model to try when the primary (or a preceding fallback) returns a rate-limit or unavailability error. Fields not set inherit from the primary `model` config.

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `provider` | enum | Yes | `anthropic`, `openai`, `gemini`, `ollama`, `opencode`, `deepseek`, `mistral`, `grok`, `lmstudio`, `localai` |
| `model` | string | Yes | Model identifier for the provider |
| `apiKeyEnv` | string | Yes | Environment variable holding the API key |
| `baseUrl` | string | No | Provider base URL override |
| `maxTokens` | number | No | Max tokens per response (inherits from primary) |
| `temperature` | number | No | Sampling temperature (inherits from primary) |
| `requestTimeoutMs` | number | No | Request timeout in ms (inherits from primary) |

### Per-Personality Model Fallbacks

Each personality can declare its own ordered fallback chain via the `modelFallbacks` field (max 5 entries). This is set through the dashboard Personality Editor or via the CLI:

```bash
# View fallbacks for the active personality
secureyeoman model personality-fallbacks get

# Set fallbacks for a specific personality (tried in order on failure)
secureyeoman model personality-fallbacks set --personality-id <id> openai/gpt-4o anthropic/claude-haiku-4-5-20251001

# Clear fallbacks
secureyeoman model personality-fallbacks clear --personality-id <id>
```

When a personality's `modelFallbacks` list is non-empty, it **overrides** the system-level `model.fallbacks` for requests using that personality. When the list is empty (the default), system-level fallbacks apply unchanged.

Each entry requires only `provider` and `model`. The API key environment variable is resolved automatically from the provider name. Supported providers: `anthropic`, `openai`, `gemini`, `deepseek`, `mistral`, `grok`, `opencode`.

### soul

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `true` | Enable the personality/skills system |
| `learningMode` | string[] | `["user_authored"]` | Allowed skill sources |
| `maxSkills` | number | `50` | Maximum number of skills (max 200) |
| `maxPromptTokens` | number | `4096` | Token budget for composed system prompt |

### mcp (in-process, legacy)

Model Context Protocol support for tool/resource interoperability via the in-process MCP server.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `true` | Enable in-process MCP protocol support |
| `serverPort` | number | `3001` | Port for MCP JSON-RPC server (1024–65535) |
| `exposeSkillsAsTools` | boolean | `true` | Expose SecureYeoman's skills as MCP tools |
| `exposeKnowledgeAsResources` | boolean | `true` | Expose Brain knowledge as MCP resources |

Example:
```yaml
mcp:
  enabled: true
  serverPort: 18790
  exposeSkillsAsTools: true
  exposeKnowledgeAsResources: true
```

### MCP Service (`@secureyeoman/mcp`)

The standalone MCP service package provides full MCP protocol compliance with 39+ tools (including web scraping, search, browser automation, and multimodal tools), 7 resources, 4 prompts, and 3 transports. It runs as a separate process and communicates with core via REST API. External MCP servers benefit from health monitoring and encrypted credential management.

**Multimodal MCP Tools** (requires `allowMultimodal` security policy enabled):
- `multimodal_generate_image` — DALL-E image generation
- `multimodal_analyze_image` — Vision analysis
- `multimodal_speak` — Text-to-speech
- `multimodal_transcribe` — Speech-to-text
- `multimodal_jobs` — List multimodal processing jobs

Configuration is via environment variables (not the YAML config file).

Every MCP request (`/mcp/v1` and the internal tool-call endpoint) needs a principal that holds `mcp:execute` — the `admin`, `operator` and `service` roles, or a key scoped to it. Core answers that question through `POST /api/v1/auth/verify`; viewer and auditor sessions are refused (403).

| Variable | Default | Description |
|----------|---------|-------------|
| `MCP_ENABLED` | `true` | Master kill switch — set to `false` to prevent startup |
| `MCP_PORT` | `3001` | HTTP server port (1024–65535) |
| `MCP_HOST` | `127.0.0.1` | Bind address |
| `MCP_TRANSPORT` | `streamable-http` | Transport mode: `streamable-http`, `sse`, `stdio`. Streamable HTTP uses per-session server instances (each `initialize` creates a new `McpServer` + transport pair, enabling concurrent sessions). |
| `MCP_AUTO_REGISTER` | `true` | Auto-register with core's MCP server list on startup |
| `MCP_CORE_URL` | `http://127.0.0.1:18789` | Core gateway URL |
| `MCP_CORE_API_KEY` | *(required)* | Key to sign in to core with, at least 32 characters; the service exits when it is missing or shorter. Core needs the same value in its own environment |
| `MCP_ADVERTISE_URL` | *(empty)* | URL under which core reaches this service, sent at registration. Empty = `http://<MCP_HOST>:<MCP_PORT>`. In Docker set the URL of the service, e.g. `http://sy-mcp:3001` |
| `MCP_EXPOSE_FILESYSTEM` | `false` | Enable filesystem tools (`fs_read`, `fs_write`, `fs_list`, `fs_search`) — admin-only |
| `MCP_ALLOWED_PATHS` | *(empty)* | Comma-separated paths the filesystem **and git** tools may use. Required by both: while empty they refuse every path. Containment is decided on whole path segments after resolving symlinks (`/data` does not admit `/data-secrets`) |
| `MCP_EXPOSE_WEB` | `false` | Enable web tools (`web_scrape_*`, `web_search*`, `web_extract_*`, `web_fetch_markdown`). While it is `false` they make no request and answer that they are disabled. Pages on private addresses are refused, also when a public name resolves to one. |
| `MCP_ALLOWED_URLS` | *(empty)* | Comma-separated domain allowlist for web tools (empty = all public URLs) |
| `MCP_WEB_RATE_LIMIT` | `10` | Max web requests per minute (1–100) |
| `MCP_EXPOSE_WEB_SCRAPING` | `true` | Sub-toggle for scraping tools (only effective when `MCP_EXPOSE_WEB=true`) |
| `MCP_EXPOSE_WEB_SEARCH` | `true` | Sub-toggle for search tools (only effective when `MCP_EXPOSE_WEB=true`) |
| `MCP_WEB_SEARCH_PROVIDER` | `duckduckgo` | Search backend of `web_search`: `duckduckgo`, `serpapi`, `tavily`, `brave`, `bing`, `exa`, `searxng` |
| `MCP_WEB_SEARCH_API_KEY` | *(empty)* | API key for SerpAPI or Tavily, and for Brave, Bing or Exa when their own key is not set (not needed for DuckDuckGo) |
| `MCP_BRAVE_SEARCH_API_KEY` | *(empty)* | Brave Search API key. `web_search_multi` asks every provider that has its own key |
| `MCP_BING_SEARCH_API_KEY` | *(empty)* | Bing Search API key |
| `MCP_EXA_API_KEY` | *(empty)* | Exa API key |
| `MCP_SEARXNG_URL` | *(empty)* | URL of a SearXNG instance, e.g. `http://localhost:8080` |
| `MCP_EXPOSE_BROWSER` | `false` | Enable browser automation tools (`browser_*`; needs the `playwright` package and its Chromium). Everything a page loads, redirects and subresources included, passes a filter that refuses private addresses and hosts outside `MCP_ALLOWED_URLS`. |
| `MCP_BROWSER_ENGINE` | `playwright` | Reserved; has no effect. The browser tools always use Playwright |
| `MCP_BROWSER_HEADLESS` | `true` | Run browser in headless mode |
| `MCP_BROWSER_MAX_PAGES` | `3` | Max concurrent browser pages (1–10) |
| `MCP_BROWSER_TIMEOUT_MS` | `30000` | Browser navigation timeout in ms (5000–120000) |
| `MCP_RATE_LIMIT_PER_TOOL` | `30` | Max tool calls per second per tool (1–1000) |
| `MCP_LOG_LEVEL` | `info` | `trace`, `debug`, `info`, `warn`, `error` or `fatal`. The `system_config` tool shows it; the service writes all its messages whatever the level |
| `MCP_PROXY_ENABLED` | `false` | Master toggle for proxy rotation layer |
| `MCP_PROXY_PROVIDERS` | *(empty)* | Comma-separated list: `brightdata`, `scrapingbee`, `scraperapi` |
| `MCP_PROXY_STRATEGY` | `round-robin` | Provider selection strategy: `round-robin` or `random` |
| `MCP_PROXY_DEFAULT_COUNTRY` | *(empty)* | Default ISO 3166-1 alpha-2 country code for geo-targeting (e.g., `US`) |
| `MCP_PROXY_BRIGHTDATA_URL` | *(empty)* | Bright Data proxy URL (e.g., `http://user:pass@brd.superproxy.io:22225`) |
| `MCP_PROXY_SCRAPINGBEE_KEY` | *(empty)* | ScrapingBee API key |
| `MCP_PROXY_SCRAPERAPI_KEY` | *(empty)* | ScraperAPI API key |
| `MCP_PROXY_MAX_RETRIES` | `3` | Max retry attempts on failure/CAPTCHA (0–10) |
| `MCP_PROXY_RETRY_BASE_DELAY_MS` | `1000` | Base delay for exponential backoff in ms (100–10000) |

#### Security Toolkit

> Exposes Kali Linux security tools as MCP tools. See `secureyeoman security setup` to provision the container and [Getting Started — Security Toolkit](guides/getting-started/getting-started.md#security-toolkit-optional) for a walkthrough.

| Variable | Default | Description |
|----------|---------|-------------|
| `MCP_EXPOSE_SECURITY_TOOLS` | `false` | Enable `sec_*` MCP tools. Must be explicitly set to `true`. |
| `MCP_SECURITY_TOOLS_MODE` | `native` | `native` — invoke tools from host PATH; `docker-exec` — invoke via `docker exec` into the container |
| `MCP_SECURITY_TOOLS_CONTAINER` | `kali-sy-toolkit` | Container name for `docker-exec` mode. Provisioned by `secureyeoman security setup`. |
| `MCP_ALLOWED_TARGETS` | *(empty)* | Comma-separated CIDRs, IP addresses and hostnames that active tools are permitted to reach. A hostname includes its subdomains; the scope is checked against the host inside a URL target, so an entry with a URL path never matches. `sec_nmap` accepts a fixed set of nmap options, and none that names another host or a file. sqlmap follows no redirect, and nuclei and WhatWeb follow one only on the same host. Use `*` for unrestricted lab/CTF mode (skips scope enforcement). Required when `MCP_EXPOSE_SECURITY_TOOLS=true`. |
| `MCP_ALLOW_BRUTE_FORCE` | `false` | Also allow `sec_hydra` and nmap's `*-brute` scripts. |
| `SHODAN_API_KEY` | *(empty)* | Shodan REST API key. Required to enable the `sec_shodan` tool. |

#### Network Evaluation & Protection

> Exposes network device automation, topology discovery, routing analysis, security auditing, NetBox integration, NVD CVE lookup, subnet utilities, and PCAP analysis. See [Network Tools Guide](guides/tools/network-tools.md) for setup and personality configuration.

| Variable | Default | Description |
|----------|---------|-------------|
| `MCP_EXPOSE_NETWORK_TOOLS` | `false` | Enable all network evaluation and protection tools. This is the only switch the MCP service checks: `security.allowNetworkTools` in Security Settings decides whether core lists the tools. |
| `MCP_ALLOWED_NETWORK_TARGETS` | *(empty)* | Comma-separated CIDR ranges and/or hostnames that SSH and active probing tools are permitted to reach, including targets that a connected device is told to ping or trace. Empty = all active tools blocked. Use `*` for unrestricted lab mode. |
| `NETBOX_URL` | *(empty)* | NetBox API base URL (e.g. `https://netbox.example.com`). Required for `netbox_*` tools. |
| `NETBOX_TOKEN` | *(empty)* | NetBox API token (read-only or read-write). Required for `netbox_*` tools. |
| `NVD_API_KEY` | *(empty)* | NVD REST API key. Optional — without it, rate limited to 5 req/30s; with it, 50 req/30s. Register at https://nvd.nist.gov/developers/request-an-api-key |

#### Twingate Remote MCP Access

> Zero-trust tunneling for private MCP servers (Phase 45). **Cannot be switched on yet**: `twingate_mcp_connect` has no target allowlist, so the MCP service ignores `MCP_EXPOSE_TWINGATE_TOOLS` and says so on startup.

| Variable | Default | Description |
|----------|---------|-------------|
| `MCP_EXPOSE_TWINGATE_TOOLS` | `false` | Reserved; has no effect (see above). |
| `TWINGATE_API_KEY` | *(empty)* | Twingate tenant API key for GraphQL management tools. Generate in the Twingate Admin Console under Settings → API. |
| `TWINGATE_NETWORK` | *(empty)* | Twingate tenant name (e.g. `acme` → calls `acme.twingate.com`). Found in your Twingate Admin Console URL. |

#### Document Tools

| Variable | Default | Description |
|----------|---------|-------------|
| `MCP_EXPOSE_PDF` | `true` | PDF analysis tools (`pdf_*`). Set to `false` to switch them off. |
| `MCP_EXPOSE_PDF_ADVANCED` | `true` | Sub-toggle for page, table, form and visual PDF analysis (only effective when `MCP_EXPOSE_PDF` is on) |
| `MCP_EXPOSE_CHARTING` | `true` | Charting tools (`chart_*`). Set to `false` to switch them off. |
| `MCP_EXPOSE_EXCALIDRAW` | `true` | Excalidraw diagram tools (`excalidraw_*`). Set to `false` to switch them off. |

#### CI/CD Tools

> See the [CI/CD Integration Guide](guides/integrations/cicd-integration.md). Each group also has a switch on the dashboard's MCP page, which decides whether core offers its tools in chat.

| Variable | Default | Description |
|----------|---------|-------------|
| `MCP_EXPOSE_GITHUB_ACTIONS` | `false` | GitHub Actions tools (`gha_*`). They use the token in `GITHUB_TOKEN`, or else `GH_TOKEN`, not the GitHub account connected in the dashboard. |
| `MCP_EXPOSE_JENKINS` | `false` | Jenkins tools (`jenkins_*`). Need the three variables below. |
| `JENKINS_URL` | *(empty)* | Jenkins base URL, e.g. `https://ci.example.com` |
| `JENKINS_USERNAME` | *(empty)* | Jenkins user name |
| `JENKINS_API_TOKEN` | *(empty)* | API token of that user, not the password |
| `MCP_EXPOSE_GITLAB_CI` | `false` | GitLab CI tools (`gitlab_*`). Need `GITLAB_TOKEN`. |
| `GITLAB_URL` | `https://gitlab.com` | GitLab server URL. Set it for the gateway too if workflows start pipelines |
| `GITLAB_TOKEN` | *(empty)* | Personal access token with the `api` scope. The same applies |
| `MCP_EXPOSE_NORTHFLANK` | `false` | Northflank tools (`northflank_*`). Need `NORTHFLANK_API_KEY`. |
| `NORTHFLANK_API_KEY` | *(empty)* | Northflank API key |

#### Other Tool Groups

> Core has a switch of its own for most of these groups, which decides whether chat offers their tools: `exposeKnowledgeBase`, `exposeDockerTools`, `exposeVoiceTools`, `exposeEdgeTools`, `exposeBullshiftTools`, `exposePhotisnadiTools`, `exposeIfranTools`, `exposeDeltaTools`, `exposeShrutiTools`, `exposeAgnosTools`, and `exposeAgnosticTools` for the [Agnostic bridge](#agnostic-qa-team-bridge). All are off by default except `exposeVoiceTools`. The dashboard's MCP page has the switches for the knowledge base and Docker. Set the others through the API, e.g. `PATCH /api/v1/mcp/config` with `{"exposeEdgeTools": true}`.

| Variable | Default | Description |
|----------|---------|-------------|
| `MCP_EXPOSE_KNOWLEDGE_BASE` | `false` | Knowledge base tools (`kb_*`): search, add, list and delete documents |
| `MCP_EXPOSE_COGNITIVE_MEMORY` | `false` | `memory_activation_stats` and `memory_associations` |
| `MCP_EXPOSE_EVAL` | `false` | Agent evaluation tools (`eval_*`). Core refuses their calls as long as the role `service` has no `eval` permission. |
| `MCP_EXPOSE_VOICE_TOOLS` | `true` | Voice profile tools (`voice_profile_*`). Core refuses their calls as long as the role `service` has no `multimodal` permission. |
| `MCP_EXPOSE_EDGE_TOOLS` | `false` | Edge fleet tools (`edge_*`). Core refuses their calls as long as the role `service` has no `edge` permission. |
| `MCP_EXPOSE_DOCKER` | `false` | Docker tools (`docker_*`). See [Docker MCP Tools](guides/deployment/docker-mcp-tools.md). |
| `MCP_DOCKER_MODE` | `socket` | `socket` — the Docker daemon the service already reaches; `dind` — the one named in `MCP_DOCKER_HOST` |
| `MCP_DOCKER_HOST` | *(empty)* | `DOCKER_HOST` for the mode `dind`, e.g. `tcp://docker:2376` |
| `MCP_EXPOSE_QUICKBOOKS_TOOLS` | `false` | QuickBooks Online tools (`qbo_*`). While it is `false` only `qbo_health` exists. |
| `QUICKBOOKS_ENVIRONMENT` | `sandbox` | `sandbox` or `production` |
| `QUICKBOOKS_CLIENT_ID`, `QUICKBOOKS_CLIENT_SECRET`, `QUICKBOOKS_REALM_ID`, `QUICKBOOKS_REFRESH_TOKEN` | *(empty)* | Credentials of the QuickBooks app; all four are needed |
| `MCP_EXPOSE_BULLSHIFT_TOOLS` | `false` | BullShift trading tools (`bullshift_*`, `trading_*`, `market_*`). See the [guide](guides/integrations/bullshift-trading-tools.md). |
| `BULLSHIFT_API_URL` | `http://localhost:8787` | BullShift API server URL |
| `ALPHAVANTAGE_API_KEY`, `FINNHUB_API_KEY` | *(empty)* | Market data provider of the `market_*` tools; one of the two is enough |
| `MCP_EXPOSE_PHOTISNADI_TOOLS` | `false` | Photisnadi task and ritual tools (`photisnadi_*`) |
| `PHOTISNADI_SUPABASE_URL`, `PHOTISNADI_SUPABASE_KEY`, `PHOTISNADI_USER_ID` | *(empty)* | Photisnadi's Supabase project, its key and your user ID; all three are needed |
| `MCP_EXPOSE_IFRAN_TOOLS` | `false` | Ifran LLM controller tools (`ifran_*`) |
| `IFRAN_API_URL` | `http://localhost:8420` | Ifran base URL |
| `MCP_EXPOSE_DELTA_TOOLS` | `false` | Delta code forge tools (`delta_*`) |
| `DELTA_URL` | `http://localhost:8070` | Delta base URL |
| `DELTA_API_TOKEN` | *(empty)* | Delta API token |
| `MCP_EXPOSE_SHRUTI_TOOLS` | `false` | Shruti audio workstation tools (`shruti_*`) |
| `SHRUTI_URL` | `http://localhost:8050` | Shruti base URL |
| `SHRUTI_API_KEY` | *(empty)* | Shruti API key |
| `MCP_EXPOSE_AEQUI_TOOLS` | `false` | Reserved; there are no Aequi tools yet |
| `AEQUI_URL` | `http://localhost:8060` | Reserved, like the switch |
| `MCP_EXPOSE_AGNOS_TOOLS` | `false` | AGNOS runtime and gateway tools (`agnos_*`) |
| `AGNOS_RUNTIME_URL` | `http://127.0.0.1:8090` | AGNOS agent runtime URL |
| `AGNOS_RUNTIME_API_KEY` | *(empty)* | AGNOS agent runtime API key |
| `AGNOS_GATEWAY_URL` | `http://127.0.0.1:8088` | AGNOS LLM gateway URL |
| `AGNOS_GATEWAY_API_KEY` | *(empty)* | AGNOS LLM gateway API key |
| `AGNOS_BRIDGE_PROFILE` | `full` | Which of this service's tools the bridge announces to AGNOS: `sensor`, `security`, `devops`, `web`, `analysis`, `full` |

#### Tool Groups That Stay Disabled

The Twingate, terminal, DLP, SRA, TEE, constitutional, organizational intent and desktop control tools stay disabled, because their checks do not hold yet, or core does not serve what they need or does not let the MCP service use it. If you switch on one of `MCP_EXPOSE_TWINGATE_TOOLS`, `MCP_EXPOSE_TERMINAL`, `MCP_EXPOSE_DLP`, `MCP_EXPOSE_SRA`, `MCP_EXPOSE_TEE`, `MCP_EXPOSE_CONSTITUTIONAL`, `MCP_EXPOSE_ORG_INTENT_TOOLS` or `MCP_EXPOSE_DESKTOP_CONTROL`, the service only writes the reason to stderr on startup.

#### Markdown for Agents (Content Negotiation)

> Native markdown fetching and publisher opt-out enforcement (Phase Tier2-MA). See [Markdown for Agents guide](guides/ai-and-llm/markdown-for-agents.md).

| Variable | Default | Description |
|----------|---------|-------------|
| `MCP_RESPECT_CONTENT_SIGNAL` | `true` | When enabled, requests to URLs that respond with `Content-Signal: ai-input=no` are refused rather than passed to the agent. Set to `false` to disable enforcement (e.g. for internal scraping where you control the servers). |

#### Agnostic QA Team Bridge

> MCP tools that delegate QA tasks to the [Agnostic](https://github.com/MacCracken/agnostic) 6-agent QA platform. Agnostic must be running separately (see its `docker-compose.yml`).

| Variable | Default | Description |
|----------|---------|-------------|
| `MCP_EXPOSE_AGNOSTIC_TOOLS` | `false` | Enable `agnostic_*` MCP tools. |
| `AGNOSTIC_URL` | `http://127.0.0.1:8000` | Base URL of the running Agnostic platform. |
| `AGNOSTIC_API_KEY` | *(empty)* | Static API key for Agnostic (`X-API-Key` header). **Preferred** — use this instead of email/password. |
| `AGNOSTIC_EMAIL` | *(empty)* | Email address for Agnostic JWT auth (fallback when `AGNOSTIC_API_KEY` is not set). |
| `AGNOSTIC_PASSWORD` | *(empty)* | Password for Agnostic JWT auth (fallback when `AGNOSTIC_API_KEY` is not set). |

**Authentication:** Set `AGNOSTIC_API_KEY` for simple, secure service-to-service auth (preferred). If only `AGNOSTIC_EMAIL` and `AGNOSTIC_PASSWORD` are set, the bridge logs in via `POST /api/auth/login` on first use and caches the token in-process (auto-refreshed when it nears expiry).

#### Agnostic CLI Lifecycle

> Used by `secureyeoman agnostic start|stop|status|logs|pull` to locate the Agnostic Docker Compose project directory.

| Variable | Default | Description |
|----------|---------|-------------|
| `AGNOSTIC_PATH` | *(auto-detect)* | Absolute path to the Agnostic project directory. Auto-detected from `../agnostic`, `~/agnostic`, `~/Repos/agnostic`, `~/Projects/agnostic` when not set. Override with `--path` flag or this variable. |

**Authentication:** The MCP service signs in to core with `MCP_CORE_API_KEY`, a key of at least 32 characters that you give to both (`openssl rand -hex 32`; Docker Compose generates one on first boot and shares it, the Helm chart takes `secrets.mcpCoreApiKey`). Core accepts it as an API key of the user `mcp-service` with the role `service`, ignores a shorter value with a warning, and does not store it. The MCP service exits when the variable is not set or its value is too short. To change the key, set the new value for both and restart them. The keys that earlier versions generated and handed out are revoked by the database migration.

See the [Getting Started Guide](guides/getting-started/getting-started.md#mcp-service-optional) for step-by-step setup instructions.

### brain

Memory and knowledge storage configuration.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `maxContentLength` | number | `4096` | Maximum characters per memory or knowledge entry (100–65536). Enforced on `remember()` and `learn()`. |
| `importanceFloor` | number | `0.05` | Memories with importance below this threshold are auto-pruned during maintenance (0.0–1.0). |
| `vector.enabled` | boolean | `false` | Search by meaning. Entries that exist already are indexed by themselves |
| `vector.provider` | enum | `"local"` | Who makes the embeddings: `local` runs `python3` with sentence-transformers, `api` asks the service in `vector.api` |
| `vector.api.provider` | enum | `"openai"` | `openai`, `gemini`, `ollama` or `hoosh`. The first two take the key of the provider from the environment |
| `vector.backend` | enum | `"faiss"` | Where the vectors are kept: `faiss`, `qdrant`, `chroma` or `agnos`. `faiss` needs the npm package `faiss-node`, which the released binary cannot load. `daimon` cannot be used, because Daimon has no routes for vectors |
| `vector.similarityThreshold` | number | `0.7` | Minimum similarity score for search results (0.0–1.0) |

When the embedding service or the vector store does not answer, the gateway starts all the same, logs the reason, and switches semantic search on once both answer.

The settings under `consolidation`, `contextRetrieval`, `workingMemory` and `salience` have no effect yet.

This section is about the gateway. `sy-core` keeps its vectors in PostgreSQL and is set up with [environment variables](guides/ai-and-llm/ollama-embeddings.md).

### heartbeat

Periodic self-check system that monitors system health, memory status, log anomalies, and triggers proactive actions.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `true` | Enable the heartbeat system |
| `intervalMs` | number | `60000` | Check interval in milliseconds (min: 5000, max: 3600000) |
| `defaultActions` | array | `[]` | Global actions to run for all checks (see below) |
| `checks` | array | *(see below)* | List of checks to run each heartbeat |

#### heartbeat.checks[]

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `name` | string | — | Display name for the check |
| `type` | enum | — | `system_health`, `memory_status`, `log_anomalies`, `integration_health`, `reflective_task`, `llm_analysis`, `custom` |
| `enabled` | boolean | `true` | Whether this check is active |
| `intervalMs` | number | — | Optional: Override global interval for this check |
| `schedule` | object | — | Optional: Conditional scheduling (see below) |
| `config` | object | `{}` | Type-specific configuration |
| `actions` | array | `[]` | Actions to trigger based on check results |

Default checks: `system_health`, `memory_status`, `log_anomalies`, `self_reflection`.

#### heartbeat.checks[].schedule

Conditional scheduling constraints for when a check should run:

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `daysOfWeek` | string[] | — | Array of days: `mon`, `tue`, `wed`, `thu`, `fri`, `sat`, `sun` |
| `activeHours.start` | string | — | Start time in `HH:mm` format (e.g., `"09:00"`) |
| `activeHours.end` | string | — | End time in `HH:mm` format (e.g., `"17:00"`) |
| `activeHours.timezone` | string | `"UTC"` | Timezone for active hours |

#### heartbeat.checks[].actions[]

Proactive actions triggered based on check results:

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `condition` | enum | — | When to trigger: `always`, `on_ok`, `on_warning`, `on_error` |
| `action` | enum | — | Action type: `webhook`, `notify`, `remember`, `execute`, `llm_analyze` |
| `config` | object | — | Action-specific configuration |

**Action: webhook**

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `url` | string | — | Webhook URL (supports env var interpolation) |
| `method` | enum | `"POST"` | HTTP method: `GET`, `POST`, `PUT` |
| `headers` | object | `{}` | Additional HTTP headers |
| `timeoutMs` | number | `30000` | Request timeout (1000–60000) |
| `retryCount` | number | `2` | Retry attempts on failure (0–5) |
| `retryDelayMs` | number | `1000` | Delay between retries (100–10000) |

**Action: notify**

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `channel` | enum | — | Channel: `email`, `slack`, `telegram`, `discord`, `console` |
| `recipients` | string[] | — | List of recipients (channel-specific) |
| `messageTemplate` | string | — | Message template with placeholders: `{{check.name}}`, `{{result.status}}`, `{{result.message}}` |

**Action: remember**

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `importance` | number | `0.5` | Memory importance (0.0–1.0) |
| `category` | string | `"heartbeat_alert"` | Memory category/tag |
| `memoryType` | enum | `"episodic"` | Memory type: `episodic`, `semantic` |

**Action: execute**

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `command` | string | — | Command to execute |
| `args` | string[] | `[]` | Command arguments |
| `timeoutMs` | number | `60000` | Execution timeout (1000–300000) |
| `captureOutput` | boolean | `true` | Capture stdout/stderr |

**Action: llm_analyze**

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `prompt` | string | — | Analysis prompt |
| `model` | string | — | Optional: Model override (defaults to cheapest available) |
| `maxTokens` | number | `500` | Max tokens for analysis (max: 10000) |
| `temperature` | number | `0.3` | Sampling temperature (0.0–2.0) |
| `expectedOutput` | enum | `"summary"` | Expected output: `boolean`, `categorize`, `extract`, `summary` |

### Proactive Heartbeat Examples

**Business Hours Health Check with Slack Alert:**

```yaml
heartbeat:
  checks:
    - name: business_health
      type: system_health
      enabled: true
      intervalMs: 300000  # Every 5 minutes
      schedule:
        daysOfWeek: [mon, tue, wed, thu, fri]
        activeHours:
          start: "09:00"
          end: "17:00"
          timezone: "America/New_York"
      actions:
        - condition: on_error
          action: notify
          config:
            channel: slack
            recipients: ["#alerts"]
            messageTemplate: "🚨 SecureYeoman health check failed: {{result.message}}"
```

**Disk Space Monitor with Webhook:**

```yaml
heartbeat:
  checks:
    - name: disk_space
      type: system_health
      enabled: true
      intervalMs: 600000  # Every 10 minutes
      actions:
        - condition: on_warning
          action: webhook
          config:
            url: "${WEBHOOK_URL}/alerts"
            method: POST
            headers:
              Authorization: "Bearer ${ALERT_TOKEN}"
            retryCount: 3
```

**Log Anomaly Detection with PagerDuty:**

```yaml
heartbeat:
  defaultActions:
    - condition: on_error
      action: webhook
      config:
        url: "${PAGERDUTY_URL}/incidents"
        method: POST
        headers:
          Authorization: "Token token=${PAGERDUTY_TOKEN}"
  checks:
    - name: error_monitor
      type: log_anomalies
      enabled: true
      intervalMs: 300000
    - name: integration_health
      type: integration_health
      enabled: true
      intervalMs: 60000
```

**Self-Reflection with Memory Recording:**

```yaml
heartbeat:
  checks:
    - name: self_reflection
      type: reflective_task
      enabled: true
      intervalMs: 1800000  # Every 30 minutes
      config:
        prompt: "Reflect on recent interactions and identify opportunities for improvement"
      actions:
        - condition: always
          action: remember
          config:
            importance: 0.6
            category: self_improvement
```

### delegation

Sub-agent delegation system configuration. Enables the primary agent to spawn specialized sub-agents for focused subtask execution.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `true` | Enable sub-agent delegation |
| `maxDepth` | number | `3` | Maximum recursive delegation depth (1–10) |
| `defaultTimeout` | number | `300000` | Default timeout per delegation in ms (max 600000) |
| `maxConcurrent` | number | `5` | Maximum simultaneous sub-agents (1–20) |
| `tokenBudget.default` | number | `50000` | Default token budget per sub-agent |
| `tokenBudget.max` | number | `200000` | Hard cap token budget per sub-agent |
| `context.sealOnComplete` | boolean | `true` | Seal (persist and clear) sub-agent conversation on completion |
| `context.brainWriteScope` | enum | `"delegated"` | `delegated` (tagged with delegationId) or `shared` (full Brain access) |

Example:
```yaml
delegation:
  enabled: true
  maxDepth: 3
  defaultTimeout: 300000
  maxConcurrent: 5
  tokenBudget:
    default: 50000
    max: 200000
  context:
    sealOnComplete: true
    brainWriteScope: delegated
```

### extensions

Lifecycle extension hooks for injecting custom logic at key stages without modifying core code.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `false` | Enable the extension system |
| `directory` | string | `./extensions` | User extension directory path |
| `allowWebhooks` | boolean | `false` | Allow outbound webhook dispatch on hook events |
| `webhookTimeout` | number | `5000` | Webhook request timeout in ms (1000-30000) |
| `maxHooksPerPoint` | number | `10` | Max registered handlers per hook point (1-50) |

Example:
```yaml
extensions:
  enabled: true
  directory: ~/.secureyeoman/extensions
  allowWebhooks: false
  webhookTimeout: 5000
  maxHooksPerPoint: 10
```

### execution

Lets the assistant write and run Python, Node.js and shell code. The code runs as a child process with the rights of the gateway, not in the sandbox: it can read and change every file that the gateway can. It gets only harmless environment variables, and `secretPatterns` are removed from its output.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `false` | Enable code execution tool |
| `allowedRuntimes` | string[] | `["node", "python", "shell"]` | Permitted runtimes |
| `sessionTimeout` | number | `1800000` | Session idle timeout in ms (60000-3600000) |
| `maxConcurrent` | number | `5` | Max concurrent execution sessions (1-20) |
| `approvalPolicy` | enum | `"first-time"` | `none` (no approval), `first-time` (each user needs one approval per runtime), `always` (per-execution approval) |
| `secretPatterns` | string[] | `[]` | Additional regex patterns for output secret filtering |

Example:
```yaml
execution:
  enabled: true
  allowedRuntimes: [python, node]
  approvalPolicy: first-time
  sessionTimeout: 1800000
  maxConcurrent: 3
```

### a2a

Agent-to-Agent protocol for cross-instance discovery and delegation.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `false` | Enable A2A protocol |
| `discoveryMethod` | enum | `"manual"` | `manual` (static peer list), `mdns` (LAN auto-discovery), `hybrid` (both) |
| `trustedPeers` | string[] | `[]` | Pre-trusted peer agent IDs (skip trust progression) |
| `port` | number | `18790` | A2A protocol listener port (1024-65535) |
| `maxPeers` | number | `20` | Maximum number of connected peers (1-100) |

Example:
```yaml
a2a:
  enabled: true
  discoveryMethod: mdns
  port: 18790
  maxPeers: 10
  trustedPeers: ["agent_jarvis"]
```

### externalBrain

Sync Brain memories and knowledge to an external program (e.g. Obsidian vault, git repo).

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `false` | Enable external brain sync |
| `provider` | enum | `"obsidian"` | `obsidian`, `git_repo`, or `filesystem` |
| `path` | string | `""` | Absolute path to vault/repo root |
| `subdir` | string | `""` | Subdirectory for FRIDAY notes (e.g. `"30 - Resources/FRIDAY"`) |
| `syncIntervalMs` | number | `0` | Auto-sync interval in ms (0 = manual only) |
| `syncMemories` | boolean | `true` | Export memories as Markdown files |
| `syncKnowledge` | boolean | `true` | Export knowledge as Markdown files |
| `includeFrontmatter` | boolean | `true` | Include YAML frontmatter with metadata |
| `tagPrefix` | string | `"secureyeoman/"` | Prefix for Obsidian tags |

Example:
```yaml
externalBrain:
  enabled: true
  provider: obsidian
  path: /home/user/Repos/second-brain
  subdir: "30 - Resources/FRIDAY"
  syncIntervalMs: 300000  # every 5 minutes
  tagPrefix: "secureyeoman/"
```

---

### storage

Controls the database backend. The `auto` mode selects PostgreSQL when `DATABASE_URL` is set and SQLite otherwise (useful for Tier 2 `lite` binaries and edge deployments).

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `backend` | enum | `"auto"` | `auto`, `pg`, or `sqlite` |
| `sqlite.path` | string | `~/.secureyeoman/data.db` | SQLite database file path (used when backend resolves to `sqlite`) |

```yaml
storage:
  backend: auto       # pg when DATABASE_URL is set, otherwise sqlite
  sqlite:
    path: ~/.secureyeoman/data.db
```

### security.secretBackend

Controls where SecureYeoman reads and writes named secrets (API keys, service credentials).

| Value | Description |
|-------|-------------|
| `auto` | The system keyring if there is one, otherwise like `env`. |
| `keyring` | OS native keyring (macOS Keychain, Linux Secret Service / GNOME Keyring). Best for single-user desktop installs. |
| `env` | Reads secrets from environment variables. Simple but leaks secrets into process environment. |
| `file` | Keeps secrets in `secrets.enc` in `core.dataDir`, encrypted with `SECUREYEOMAN_ENCRYPTION_KEY`. The gateway does not start with it unless you set that key, to 16 characters or more. |
| `vault` | HashiCorp Vault (or OpenBao) KV v2. Requires `security.vault` to be configured. |

### security.vault

Required when `secretBackend: vault`. Supports AppRole authentication (recommended for production) or a static token (simpler but less secure).

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `address` | string | — | Vault server address (e.g. `https://vault.example.com:8200`) |
| `mount` | string | `"secret"` | KV v2 mount path |
| `namespace` | string | `""` | Vault Enterprise namespace. Leave blank for Community Edition. |
| `roleIdEnv` | string | `"VAULT_ROLE_ID"` | Env var holding the AppRole `role_id`. Used when `tokenEnv` is not set. |
| `secretIdEnv` | string | `"VAULT_SECRET_ID"` | Env var holding the AppRole `secret_id`. |
| `tokenEnv` | string | `"VAULT_TOKEN"` | Env var holding a static Vault token. Takes precedence over AppRole if set. |
| `fallback` | boolean | `false` | If `true`, fall back to the `auto` backend when Vault is unreachable rather than failing hard. |

See the [Secrets Management Guide](guides/security/secrets-management.md) for AppRole setup and rotation configuration.

### intent

Machine-readable Organizational Intent configuration (Phase 48). The intent system is only active when `security.allowOrgIntent: true`.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `filePath` | string | `""` | Optional path to an OrgIntent JSON file to seed on first startup (creates a draft intent doc; does not overwrite an existing active intent). |
| `signalRefreshIntervalMs` | number | `60000` | How often the background signal monitor re-evaluates all data-source signals and logs degradation events (minimum: 5000 ms). |

The intent system is managed primarily via the dashboard (Settings → Intent) or the REST API at `/api/v1/intent`. See the [Organizational Intent Guide](guides/platform-features/organizational-intent.md) for authoring and pipeline enforcement details.

**OPA Policy Integration**

When `policies[]` in an OrgIntent document includes entries with a `rego` field, `checkPolicies()` evaluates them against a running OPA sidecar:

| Variable | Default | Description |
|----------|---------|-------------|
| `OPA_ADDR` | *(empty)* | Base URL of the OPA sidecar (e.g. `http://localhost:8181`). When set, policies with a `rego` field are evaluated via `POST ${OPA_ADDR}/v1/data/secureyeoman/allow`. Natural-language rule matching is used as a fallback when OPA is unavailable or returns an error. |

---

### SSO / OIDC

Identity providers are configured at runtime via the admin API, not in the YAML config file. The `auth.identity_providers` table stores all provider config.

```bash
# Create an OIDC provider via API
curl -X POST http://localhost:18789/api/v1/auth/sso/providers \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Okta",
    "type": "oidc",
    "issuerUrl": "https://your-org.okta.com",
    "clientId": "0oa...",
    "clientSecret": "...",
    "scopes": "openid email profile",
    "autoProvision": true,
    "defaultRole": "viewer"
  }'

# List providers (public endpoint — shows enabled providers for the login page)
curl http://localhost:18789/api/v1/auth/sso/providers

# Initiate SSO login
# Redirect the browser to:
GET http://localhost:18789/api/v1/auth/sso/authorize/<providerId>
```

Supported provider type: `oidc` (Okta, Azure AD, Auth0, Google Workspace, and any standards-compliant OIDC issuer). There is no SAML. See [Single Sign-On](guides/security/sso-saml.md).

---

### logging

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `level` | enum | `"info"` | `trace`, `debug`, `info`, `warn`, `error` |
| `format` | enum | `"json"` | `json` or `pretty` |

### logging.output[] (file writer)

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `type` | enum | — | `file` or `stdout` |
| `path` | string | — | Log file path (for `file` type) |
| `rotation` | enum | `"daily"` | `hourly`, `daily`, or `weekly` |
| `retention` | string | `"30d"` | Retention period |
| `maxSize` | string | `"100MB"` | Max file size before rotation |

### Log Rotation

The `LogRotator` supports size-based and age-based rotation with optional gzip compression:

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `maxSizeBytes` | number | `104857600` | Max log file size in bytes (100MB) |
| `maxAgeDays` | number | `30` | Delete rotated files older than this |
| `retentionDays` | number | `90` | Total retention period for rotated files |
| `compressRotated` | boolean | `true` | Gzip compress rotated log files |

### Prometheus Metrics

The `/metrics` endpoint exposes Prometheus-compatible metrics. It is served on the main gateway port without authentication, and only to private addresses that connect directly: a request that came through a reverse proxy gets 403, because every client behind it has the proxy's address.

Configure via the `metrics.export.prometheus` section in the YAML config:

```yaml
metrics:
  export:
    prometheus:
      enabled: true
      path: /metrics
```

See `deploy/prometheus/alert-rules.yml` for pre-built alert rules and `docs/ops/grafana/` for Grafana dashboards.

---

## Integration Configuration

Platform integrations (Telegram, Discord, etc.) are configured at runtime, not in the YAML config file. Bot tokens and credentials are stored in the SQLite integrations database and managed via the dashboard UI or REST API.

```
# Create a Telegram integration via API:
POST /api/v1/integrations
{
  "platform": "telegram",
  "displayName": "My Telegram Bot",
  "enabled": true,
  "config": { "botToken": "<your-bot-token>" }
}

# Then start it:
POST /api/v1/integrations/:id/start
```

Or use the dashboard **Connections** page to connect with a form.

---

## Environment Variables

All security-sensitive values are referenced by environment variable name in the config file (never stored directly).

| Variable | Required | Description |
|----------|----------|-------------|
| `SECUREYEOMAN_SIGNING_KEY` | Yes | Audit chain HMAC-SHA256 signing key (32+ chars). Without it the Rust server derives the key from the JWT secret and warns at boot: entries then verify only while that secret stays the same (never across restarts with an ephemeral one) |
| `SECUREYEOMAN_TOKEN_SECRET` | Yes | JWT signing secret (32+ chars); auto-generated and persisted in DB if not set |
| `SECUREYEOMAN_ENCRYPTION_KEY` | Yes | AES-256-GCM encryption key (32+ chars) |
| `SECUREYEOMAN_ADMIN_PASSWORD` | Yes | Admin login password (32+ chars) |
| `ANTHROPIC_API_KEY` | One AI key required | Anthropic Claude API key |
| `OPENAI_API_KEY` | One AI key required | OpenAI GPT API key |
| `GOOGLE_GENERATIVE_AI_API_KEY` | One AI key required | Google Gemini API key |
| `OLLAMA_BASE_URL` | Optional | Ollama server URL (default: `http://localhost:11434`) |
| `OPENCODE_API_KEY` | One AI key required | OpenCode Zen API key |
| `SECUREYEOMAN_PORT` | No | Gateway port override |
| `SECUREYEOMAN_HOST` | No | Gateway bind address override |
| `SECUREYEOMAN_LOG_LEVEL` | No | Log level override |
| `SECUREYEOMAN_TLS_ENABLED` | No | Enable HTTPS on the gateway (`true`/`false`, default `false`) |
| `SECUREYEOMAN_TLS_CERT_PATH` | No | Path to TLS certificate file (PEM) |
| `SECUREYEOMAN_TLS_KEY_PATH` | No | Path to TLS private key file (unencrypted PEM) |
| `SECUREYEOMAN_TLS_CA_PATH` | No | Path to CA cert for mTLS client verification (use with care — enables mutual TLS) |
| `SECUREYEOMAN_TLS_AUTO_GENERATE` | No | Auto-generate a self-signed dev cert if no cert/key are provided (`true`/`false`) |
| `SECUREYEOMAN_ALLOW_REMOTE_ACCESS` | No | Allow connections from non-RFC-1918 IPs (`true`/`false`, default `false`); always pair with TLS |
| `SECUREYEOMAN_CORS_ORIGINS` | No | Comma-separated list of allowed CORS origins (e.g. `https://app.example.com`) |
| `SECUREYEOMAN_AUTH_LOGIN_MAX_ATTEMPTS` | No | Max login attempts per IP before lockout (default: `5`) |
| `SECUREYEOMAN_AUTH_LOGIN_WINDOW_MS` | No | Login rate-limit window in ms (default: `900000` = 15 min) |
| `NODE_ENV` | No | Node environment (`development`, `production`) |
| `MCP_ENABLED` | No | Enable the MCP service (default: `true`) |
| `MCP_PORT` | No | MCP service port (default: `3001`) |
| `MCP_HOST` | No | MCP service bind address (default: `127.0.0.1`) |
| `MCP_TRANSPORT` | No | MCP transport: `streamable-http`, `sse`, `stdio` |
| `MCP_AUTO_REGISTER` | No | Auto-register MCP service with core (default: `true`) |
| `MCP_CORE_URL` | No | Core gateway URL (default: `http://127.0.0.1:18789`) |
| `MCP_CORE_API_KEY` | For the MCP service | Key of at least 32 characters the MCP service signs in to core with; the same value for both |
| `MCP_EXPOSE_FILESYSTEM` | No | Enable MCP filesystem tools (default: `false`) |
| `MCP_ALLOWED_PATHS` | No | Comma-separated allowed filesystem paths |
| `MCP_EXPOSE_WEB` | No | Enable web scraping/search tools (default: `false`) |
| `MCP_ALLOWED_URLS` | No | Comma-separated domain allowlist for web tools |
| `MCP_WEB_RATE_LIMIT` | No | Max web requests per minute (default: `10`) |
| `MCP_EXPOSE_WEB_SCRAPING` | No | Sub-toggle for scraping tools (default: `true`) |
| `MCP_EXPOSE_WEB_SEARCH` | No | Sub-toggle for search tools (default: `true`) |
| `MCP_WEB_SEARCH_PROVIDER` | No | Search backend: `duckduckgo` (default), `serpapi`, `tavily`, `brave`, `bing`, `exa`, `searxng` |
| `MCP_WEB_SEARCH_API_KEY` | No | API key for SerpAPI or Tavily; Brave, Bing, Exa and SearXNG have [variables of their own](#mcp-service-secureyeomanmcp) |
| `MCP_EXPOSE_BROWSER` | No | Enable browser automation tools (default: `false`) |
| `MCP_BROWSER_ENGINE` | No | Reserved; has no effect (the tools always use Playwright) |
| `MCP_BROWSER_HEADLESS` | No | Headless mode (default: `true`) |
| `MCP_BROWSER_MAX_PAGES` | No | Max concurrent browser pages (default: `3`) |
| `MCP_BROWSER_TIMEOUT_MS` | No | Browser timeout in ms (default: `30000`) |
| `MCP_RATE_LIMIT_PER_TOOL` | No | MCP tool rate limit per second (default: `30`) |
| `MCP_LOG_LEVEL` | No | Shown by `system_config`; filters no messages (default: `info`) |
| `DATABASE_URL` | No | Full PostgreSQL connection string (overrides the `DATABASE_*` variables below) |
| `DATABASE_HOST` | No | PostgreSQL host (default: `localhost`) |
| `DATABASE_PORT` | No | PostgreSQL port (default: `5432`) |
| `DATABASE_USER` | No | PostgreSQL user |
| `DATABASE_NAME` | No | PostgreSQL database name |
| `PGSSLMODE` | No | TLS to PostgreSQL: `disable` or `require`. `sslmode` in `DATABASE_URL` decides first, then this, then `core.database.ssl` |
| `DATABASE_CA` | No | PEM text of the CA that signed the server's certificate. The TypeScript gateway checks the certificate whenever TLS is on; sy-core only with `sslmode=verify-full` and `PGSSLROOTCERT` |
| `SECUREYEOMAN_DASHBOARD_DIST` | No | Path to pre-built dashboard SPA dist (overridden by `--dashboard-dist` CLI flag) |
| `SECUREYEOMAN_TRAINING_DIR` | No | Directory that distillation jobs, curated datasets and exported preference pairs are written to, and that training containers get their data from (gateway; default: `training` in `core.dataDir`) |
| **Security Toolkit** | | |
| `MCP_EXPOSE_SECURITY_TOOLS` | No | Enable Kali `sec_*` MCP tools (default: `false`) |
| `MCP_ALLOWED_TARGETS` | No | Comma-separated CIDRs/hostnames permitted for security tools. Required when security tools enabled; use `*` for unrestricted CTF/lab mode. |
| `MCP_ALLOW_BRUTE_FORCE` | No | Also allow `sec_hydra` and nmap's `*-brute` scripts (default: `false`) |
| `SHODAN_API_KEY` | No | Shodan REST API key — required to enable the `sec_shodan` tool |
| **Network Tools (Phase 46)** | | |
| `MCP_EXPOSE_NETWORK_TOOLS` | No | Enable network evaluation & protection tools (default: `false`; `security.allowNetworkTools` decides whether core lists them) |
| `MCP_ALLOWED_NETWORK_TARGETS` | No | Comma-separated CIDRs/hostnames for SSH and active probing tools. Empty = active tools blocked. |
| `NETBOX_URL` | No | NetBox API base URL (e.g. `https://netbox.example.com`) — required for `netbox_*` tools |
| `NETBOX_TOKEN` | No | NetBox API token — required for `netbox_*` tools |
| `NVD_API_KEY` | No | NVD REST API key — optional but increases rate limit from 5 to 50 req/30s |
| **Twingate (Phase 45)** | | |
| `MCP_EXPOSE_TWINGATE_TOOLS` | No | Reserved; has no effect until `twingate_mcp_connect` has a target allowlist |
| `TWINGATE_API_KEY` | No | Twingate tenant API key for GraphQL management tools |
| `TWINGATE_NETWORK` | No | Twingate tenant name (e.g. `acme` → calls `acme.twingate.com`) |
| **Document Tools** | | |
| `MCP_EXPOSE_PDF` | No | PDF analysis tools (default: `true`) |
| `MCP_EXPOSE_PDF_ADVANCED` | No | Advanced PDF tools (default: `true`) |
| `MCP_EXPOSE_CHARTING` | No | Charting tools (default: `true`) |
| `MCP_EXPOSE_EXCALIDRAW` | No | Excalidraw diagram tools (default: `true`) |
| **Other MCP tool groups** | | See [CI/CD Tools](#cicd-tools) and [Other Tool Groups](#other-tool-groups) for their addresses and credentials |
| `MCP_EXPOSE_KNOWLEDGE_BASE` | No | Knowledge base tools (default: `false`) |
| `MCP_EXPOSE_COGNITIVE_MEMORY` | No | Cognitive memory tools (default: `false`) |
| `MCP_EXPOSE_EVAL` | No | Agent evaluation tools (default: `false`) |
| `MCP_EXPOSE_GITHUB_ACTIONS` | No | GitHub Actions tools (default: `false`) |
| `MCP_EXPOSE_JENKINS` | No | Jenkins tools (default: `false`) |
| `MCP_EXPOSE_GITLAB_CI` | No | GitLab CI tools (default: `false`) |
| `MCP_EXPOSE_NORTHFLANK` | No | Northflank tools (default: `false`) |
| **Markdown for Agents (Phase Tier2-MA)** | | |
| `MCP_RESPECT_CONTENT_SIGNAL` | No | Refuse content from URLs returning `Content-Signal: ai-input=no` (default: `true`). Set `false` to disable. |
| **Vault / Secrets (Phase 41-42)** | | |
| `VAULT_ROLE_ID` | No | HashiCorp Vault AppRole `role_id` — read when `security.vault.roleIdEnv` is `VAULT_ROLE_ID` |
| `VAULT_SECRET_ID` | No | HashiCorp Vault AppRole `secret_id` |
| `VAULT_TOKEN` | No | Static Vault token (takes precedence over AppRole when set) |
| **Organizational Intent (Phase 48)** | | |
| `OPA_ADDR` | No | OPA sidecar base URL (e.g. `http://localhost:8181`). When set, OrgIntent `policies[]` with a `rego` field are evaluated via the OPA sidecar. Falls back to natural-language rule matching on error. |
| **Agnostic QA Bridge** | | |
| `MCP_EXPOSE_AGNOSTIC_TOOLS` | No | Enable `agnostic_*` MCP tools (default: `false`) |
| `AGNOSTIC_URL` | No | Agnostic platform base URL (default: `http://127.0.0.1:8000`) |
| `AGNOSTIC_API_KEY` | No | Agnostic static API key (`X-API-Key` header) — preferred over email/password |
| `AGNOSTIC_EMAIL` | No | Agnostic email for JWT auth (fallback when `AGNOSTIC_API_KEY` is not set) |
| `AGNOSTIC_PASSWORD` | No | Agnostic password for JWT auth (fallback when `AGNOSTIC_API_KEY` is not set) |
| `AGNOSTIC_PATH` | No | Absolute path to the Agnostic Docker Compose project directory (auto-detected when not set) |
| **Dashboard Dev Server** | | |
| `VITE_GATEWAY_URL` | No | Gateway URL for Vite dev server proxy (default: `http://127.0.0.1:18789`). Set to `https://core:18789` in `.env.dev` when TLS is enabled. |
| `MCP_CORE_URL` | No | URL the MCP service uses to reach the core gateway (default: `http://127.0.0.1:18789`). Set to `https://core:18789` in `.env.dev` when TLS is enabled. The certificate of core is checked, except with `NODE_ENV=development` or `NODE_TLS_REJECT_UNAUTHORIZED=0`; see [TLS certificates](guides/security/tls-certificates.md#mcp--core-over-https). |
| `VITE_HOST` | No | Host the Vite dev server binds to (default: `0.0.0.0`) |
| `VITE_ALLOWED_HOSTS` | No | Comma-separated hostnames the Vite dev server accepts (e.g. `dev.yourdomain.com`). Set in `.env.dev` (gitignored). |
| `VITE_TLS_CERT` | No | Path to PEM cert for Vite dev server HTTPS, relative to repo root (e.g. `certs/certificate.txt`). Set in `.env.dev`. |
| `VITE_TLS_KEY` | No | Path to **unencrypted** PEM private key for Vite dev server HTTPS, relative to repo root. Set in `.env.dev`. |
