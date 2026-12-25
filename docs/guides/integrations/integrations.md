# Integration Setup Guide

SecureYeoman connects to messaging platforms, mail, calendars and development tools: it receives their messages and sends messages to them.

What works depends on the server:

- **The gateway** (released binaries, published container image) has the platforms below. It keeps a connection to each started platform and stores the messages that come in.
- **`sy-core`** (built by `Dockerfile` and `docker-compose.yml`) has GitHub, Gmail, Google Calendar, Jira, Linear, Notion, Todoist and Twitter. It sends messages and serves the tools of these platforms, but does not receive messages. For every other platform, starting, testing and sending answer `501`.

## Answers to Incoming Messages

On the gateway the assistant answers the messages that come in from a chat platform or by mail, if you say to whom. `sy-core` does not receive messages.

> **Set `allowedSenders`, or nobody gets an answer.** Anybody can write to a bot, and every answer costs money. Without the setting the messages are stored and not answered, and the log names the sender.

`allowedSenders` belongs to the `config` of the integration: a list, or a text with commas. In the dashboard it is the field **Allowed Senders**.

| Entry | Who gets an answer |
|-------|--------------------|
| The ID that the platform uses for the sender: the numeric user ID on Telegram and Discord, the member ID on Slack, the address for mail, the phone number on WhatsApp | This sender. On Telegram, Discord, Slack, WhatsApp, iMessage and Twitter the assistant can also use its tools and memories, as in the chat of the dashboard. On all other platforms, such as mail and the generic Webhook, it cannot, because the sender there is only a claim |
| `*` | Everybody, but without tools and memories |

- **Personality**: the one in `personalityId` of the integration's `config`, or the one that a routing rule names, else the active one. If a personality is named that does not exist, there is no answer.
- **Conversation**: each chat, and each thread, keeps its own. The assistant sees up to 20 earlier messages of it.
- **Send or ask first**: the setting **Integration Access** of the personality decides. With `auto` the answer goes out. With `draft` or `suggest` it waits under **Chat > Group Chat**, where you send, change or discard it, and you get a notification. If the personality has a list of integrations, it answers only through these. Without a list the mode is `auto`, and `draft` for Gmail and Twitter, where the answer would go out in your name.
- **The same checks as in the chat of the dashboard**: guardrails, tool switches, and the limits for tokens and costs.
- **Limits**: 20 answers per chat in 10 minutes, and 100 per hour and integration to senders that only `*` lets in.
- **No loops**: messages of other bots and automatic mail (newsletters, out-of-office replies) are stored, but not answered.
- **Not answered at all**: events of GitHub, GitLab, Jira, calendars and the like, and integrations that cannot send, for example mail without `enableSend`.

An enabled integration starts together with the gateway. If several gateways share one database, each message is answered once.

You can also:

- Read and answer messages yourself, in the dashboard under **Chat > Group Chat**
- Forward a message, answer it with a fixed text, or send it to a webhook with a rule under **Connections > Routing Rules**
- Send it to a service of yours with an outbound webhook (`POST /api/v1/outbound-webhooks`, event `message.inbound`)

## Supported Platforms

| Platform | Status | Dashboard tab | Features |
|----------|--------|---------------|----------|
| Airtable | Stable | Productivity | Personal access token, base/record management |
| CLI      | Stable | Messaging | Built-in REST API / command-line interface |
| Discord  | Stable | Messaging | Slash commands, embeds, guild messages |
| Email (IMAP/SMTP) | Stable | Email | Any IMAP/SMTP provider — ProtonMail Bridge, Outlook, Yahoo, Fastmail |
| Figma    | Stable | DevOps | File comments, design metadata, REST polling |
| GitHub   | Stable | DevOps | Posts comments and reviews; receives pushes, issues, pull requests and comments over a webhook |
| GitLab   | Stable | DevOps | Webhooks, MR comments, issue events, self-hosted support |
| Gmail    | Stable | Email | OAuth2, polling, label filtering, send/receive |
| Google Calendar | Stable | Productivity | OAuth2, event polling, quick-add event creation |
| Google Chat | Stable | Messaging | Sends bot and card messages; does not receive |
| iMessage | Beta   | Messaging | macOS only, AppleScript send, chat.db polling |
| Linear   | Stable | Productivity | Issue creation via GraphQL; does not receive |
| Notion   | Stable | Productivity | API token, database polling, page creation |
| Slack    | Stable | Messaging | Socket mode, slash commands, mentions |
| Spotify  | Stable | Productivity | Reports played tracks, adds a track to the queue, OAuth2 |
| Stripe   | Stable | Productivity | Checks the API key; webhook events are not received |
| Telegram | Stable | Messaging | Long-polling, commands, text messages |
| Todoist  | Stable | Productivity | Task and project management via REST API |
| Twitter / X | Stable | Messaging | Mention polling (Bearer Token), tweet replies (OAuth 1.0a) |
| Webhook  | Stable | Messaging | Generic inbound/outbound HTTP webhooks |
| YouTube  | Stable | Productivity | Video search, channel data, playlist management |
| Zapier   | Stable | DevOps | Sends to a Zapier catch hook; does not receive |

The gateway also has WhatsApp, Signal, Microsoft Teams, QQ, DingTalk, LINE, Jira, AWS and Azure DevOps.

> **Platforms that send webhooks to SecureYeoman:** the gateway has endpoints for GitHub, GitLab, Jira, Azure DevOps and the generic Webhook. There is none for Linear, Stripe, Zapier, LINE, DingTalk, QQ, Signal, Teams and Google Chat, so messages from them do not arrive.

### Dashboard tab organisation

| Tab | Platforms |
|-----|-----------|
| **Messaging** | Telegram, Discord, Slack, WhatsApp, Signal, Teams, Google Chat, iMessage, QQ, DingTalk, Line, CLI, Webhook, Twitter/X |
| **Email** | Gmail, Email (IMAP/SMTP) |
| **Productivity** | Notion, Stripe, Linear, Google Calendar, Airtable, Todoist, Spotify, YouTube |
| **DevOps** | GitHub, GitLab, Jira, AWS, Azure, Figma, Zapier |
| **OAuth** | Google OAuth, GitHub OAuth |

The **MCP** tab of the Connections page lists ready-made entries for other MCP servers, see [MCP servers of others](#mcp-servers-of-others).

## Native MCP Integration Tools

Six productivity platforms expose native MCP tools that let agents interact with external APIs — creating issues, managing events, querying databases, and more.

| Platform | Tools | Auth method | Core route prefix |
|----------|-------|-------------|-------------------|
| Google Calendar | 7 (`gcal_*`) | OAuth2 | `/api/v1/integrations/googlecalendar/` |
| Linear | 7 (`linear_*`) | API key | `/api/v1/integrations/linear/` |
| Todoist | 6 (`todoist_*`) | Bearer token | `/api/v1/integrations/todoist/` |
| Jira | 8 (`jira_*`) | Basic auth (email + API token) | `/api/v1/integrations/jira/` |
| Notion | 7 (`notion_*`) | Internal integration token | `/api/v1/integrations/notion/` |
| Google Workspace | 14 (`gdrive_*`, `gsheets_*`, `gdocs_*`) | OAuth2 | `/api/v1/integrations/gdrive/`, `gsheets/`, `gdocs/` |

### How credentials are resolved

**OAuth-based** (Google Calendar, Google Workspace): In the gateway, tokens are stored when you sign in with Google. For the calendar tools, open `/api/v1/auth/oauth/googlecalendar` of the gateway in the browser; the dashboard has no button for it. The `OAuthTokenService` automatically refreshes expired tokens. The Google Workspace tools do not work yet: they do not find the token of the sign-in with Google Drive, and the plain Google account has no right to files.

**Integration-config-based** (Linear, Todoist, Jira, Notion): Credentials are stored in the connection config when you create the integration under Connections > Integrations. The route handler finds the first enabled integration for the platform and extracts the API key/token.

**With `sy-core`**, the credentials come from a stored integration or from the environment: `GOOGLE_CALENDAR_OAUTH_TOKEN`, `LINEAR_API_KEY`, `TODOIST_API_KEY`, `NOTION_API_KEY`, and `JIRA_BASE_URL` with `JIRA_EMAIL` and `JIRA_API_TOKEN`. It has no sign-in with Google and no Google Workspace tools (`gdrive_*`, `gsheets_*`, `gdocs_*`).

### Multi-Search Aggregation

The `web_search_multi` MCP tool fans out a query to all available search providers simultaneously:

- **Built-in backends**: DuckDuckGo (no key needed), SerpAPI, Tavily, Brave Search, Bing, Exa, SearxNG. SerpAPI and Tavily share `MCP_WEB_SEARCH_API_KEY`: only the one that `MCP_WEB_SEARCH_PROVIDER` names takes part
- **Deduplication**: Results from multiple providers are deduplicated by URL (domain + path)
- **Ranking**: Results seen by more providers rank higher

The web tools are off by default: set `MCP_EXPOSE_WEB=true` for the MCP service. Configure API keys in the dashboard under Administration > Secrets, or via environment variables.

### Secrets Management

Service API keys can be managed in two ways:

1. **Dashboard** (gateway only): Administration > Secrets > Service API Keys — categorized UI with inline edit/remove
2. **Environment variables**: `MCP_BRAVE_SEARCH_API_KEY`, `MCP_EXA_API_KEY`, etc. (env vars take precedence over stored secrets)

The MCP service asks core for the stored keys when it starts, so restart it after a change. `sy-core` gives them only to the service that signs in with `MCP_CORE_API_KEY`, and only the keys that the service has a setting for.

---

## Common Setup Pattern

Most integrations follow the same lifecycle. Create via the dashboard or API, then start and test:

```bash
# Create an integration
curl -X POST http://localhost:18789/api/v1/integrations \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "platform": "<platform>",
    "displayName": "<name>",
    "enabled": true,
    "config": { ... }
  }'

# Start receiving/sending messages
POST /api/v1/integrations/:id/start

# Test the credentials (on the gateway, start the integration first)
POST /api/v1/integrations/:id/test
```

Platform-specific `config` objects are documented in each section below.

> **Webhook endpoints need a secret, not a sign-in.** The proof is the signature or the secret token that the platform sends. Set the same secret in the platform and as `webhookSecret` in the `config` of the integration (`secret` for the generic Webhook). Without one the gateway answers `503`, and with a wrong one `401`. A delivery that arrives a second time is acknowledged but not processed again. The body can have at most 1 MB.

---

## CLI

The CLI integration represents the built-in REST API interface as a dashboard-visible connection. No external credentials needed.

```json
{ "platform": "cli", "config": {} }
```

- **Inbound**: Messages arrive via REST API or task executor
- **Outbound**: `sendMessage()` is a no-op; consumers read responses via API
- Rate limit: 100 msg/s

## Telegram

1. Create a bot via [@BotFather](https://t.me/BotFather) and copy the token

```json
{ "platform": "telegram", "config": { "botToken": "123456:ABC-DEF...", "allowedSenders": "123456789" } }
```

**Commands**: `/start` (welcome), `/help` (commands), `/status` (agent status)

## Discord

1. Create an app at [Discord Developer Portal](https://discord.com/developers/applications)
2. Create a bot user and copy the token
3. Enable **Message Content Intent** in Bot settings
4. Invite with `applications.commands` and `bot` scopes

```json
{
  "platform": "discord",
  "config": { "botToken": "...", "clientId": "...", "guildId": "..." }
}
```

**Slash commands**: `/ask <question>`, `/status`, `/help`, `/feedback`

## Slack

1. Create a Slack app [from a manifest](https://api.slack.com/apps?new_app=1) with the manifest below. For an app that exists, edit it under **App Manifest** in the app settings and reinstall the app when Slack asks for it
2. Under **Basic Information > App-Level Tokens**, generate a token with the scope `connections:write` (`xapp-...`)
3. Install the app and copy the bot token (`xoxb-...`)

```json
{
  "platform": "slack",
  "config": { "botToken": "xoxb-...", "appToken": "xapp-..." }
}
```

**App manifest** ([format](https://docs.slack.dev/reference/app-manifest)): change the display name as you like, but not the commands, the function's name `friday_process` or the names of its inputs, because the integration listens for exactly these.

```json
{
  "_metadata": { "major_version": 1 },
  "display_information": { "name": "FRIDAY" },
  "features": {
    "bot_user": { "display_name": "FRIDAY" },
    "slash_commands": [
      { "command": "/friday", "description": "Send a message", "usage_hint": "<message>" },
      { "command": "/friday-status", "description": "Show the connection status" },
      { "command": "/friday-modal", "description": "Describe a task in a dialog" }
    ]
  },
  "oauth_config": {
    "scopes": {
      "bot": [
        "app_mentions:read",
        "channels:history",
        "chat:write",
        "commands",
        "files:read",
        "groups:history",
        "im:history",
        "mpim:history"
      ]
    }
  },
  "settings": {
    "org_deploy_enabled": true,
    "socket_mode_enabled": true,
    "function_runtime": "remote",
    "interactivity": { "is_enabled": true },
    "event_subscriptions": {
      "bot_events": [
        "app_mention",
        "function_executed",
        "message.channels",
        "message.groups",
        "message.im",
        "message.mpim"
      ]
    }
  },
  "functions": {
    "friday_process": {
      "title": "Process a task",
      "description": "Hands a task to the agent",
      "input_parameters": {
        "task": {
          "type": "string",
          "title": "Task",
          "description": "What the agent should do",
          "is_required": true,
          "name": "task"
        },
        "channel": {
          "type": "slack#/types/channel_id",
          "title": "Channel",
          "description": "Where the answer goes",
          "is_required": false,
          "name": "channel"
        }
      },
      "output_parameters": {}
    }
  }
}
```

**Slash commands**: `/friday <message>`, `/friday-status`, `/friday-modal`

**Workflow Builder**: the function `friday_process` appears as a step of the app, with the input `task` and the optional input `channel`. The answer goes to that channel, and nowhere without one. The step ends as soon as the task has been handed over and has no output. Slack requires `org_deploy_enabled` for an app with functions, does not offer custom steps on the Free plan, and in an Enterprise organization the app has to be installed for the organization and added to a workspace ([details](https://docs.slack.dev/workflows/workflow-steps)). Slack retired the older "steps from apps" on September 26, 2024: a workflow that used one needs this step instead.

To leave out the Workflow Builder step, remove `functions`, `function_runtime`, `org_deploy_enabled` and the event `function_executed`.

## GitHub

1. Generate a [Personal Access Token](https://github.com/settings/tokens) with `repo` scope
2. Choose a webhook secret. The gateway does not start the integration without one

```json
{
  "platform": "github",
  "config": { "personalAccessToken": "ghp_...", "webhookSecret": "your-webhook-secret" }
}
```

**chatId format**: `owner/repo/issues/123` or `owner/repo/pulls/456`

To receive events, add a webhook to the repository (Settings > Webhooks) with the address `https://your-secureyeoman.example.com/api/v1/webhooks/github/<integration-id>`, the content type `application/json` and the same secret.

> To start a workflow from a GitHub event, use the [CI/CD webhooks](cicd-integration.md#webhook-setup-inbound-events).

## Gmail

Gmail uses OAuth2 for secure access. SecureYeoman polls via the Gmail History API and sends via the Gmail REST API.

### Sign-in with Google (gateway only)
1. Open `/api/v1/auth/oauth/gmail` of the gateway in the browser. The dashboard has no button for it
2. Grant the permissions. The account then appears under **Connections > Integrations > OAuth**

This is enough for the `gmail_*` tools, see [Gmail & Twitter MCP Tools](gmail-twitter-mcp.md). To receive messages, create the integration through the API, see [API Setup](#api-setup).

### Dashboard Setup
**Connections > Integrations > Email** > **Connect Gmail** asks for an access token. This works with `sy-core`. The gateway does not start the integration, because it needs a refresh token too.

### Config Options
- `enableRead` — Poll inbox (default: off)
- `enableSend` — Allow sending (default: off)
- `labelFilter` — `all`, `label` (existing), or `custom` (auto-created)
- `labelName` — Label name when using `label` or `custom` filter
- `pollIntervalMs` — Polling interval in ms (default: 30000)

### Prerequisites
```bash
GMAIL_OAUTH_CLIENT_ID=<YOUR_GOOGLE_CLIENT_ID>
GMAIL_OAUTH_CLIENT_SECRET=<YOUR_GOOGLE_CLIENT_SECRET>
# Can reuse GOOGLE_OAUTH_CLIENT_ID/SECRET if same GCP project
```

> **Docker users:** Pass `--env-file` when starting the stack so these values are picked up for variable substitution:
> ```bash
> docker compose --env-file .env.dev --profile dev up -d
> ```
> Without `--env-file`, the compose file's `${GMAIL_OAUTH_CLIENT_ID:-}` entries resolve to empty. See [Troubleshooting](../../troubleshooting.md#oauth--docker-issues).

### API Setup
```json
{
  "platform": "gmail",
  "config": {
    "accessToken": "ya29...", "refreshToken": "1//...",
    "email": "user@gmail.com",
    "enableRead": true, "enableSend": false, "labelFilter": "all"
  }
}
```

Rate limit: 2 msg/s

---

## Email (IMAP/SMTP)

Connects to any standard IMAP/SMTP mail server (ProtonMail Bridge, Outlook, Yahoo, Fastmail, self-hosted). Uses IMAP IDLE for real-time notifications with fallback polling. Outbound via SMTP/nodemailer.

### Dashboard Setup
1. **Dashboard > Connections > Integrations > Email** tab > **Connect** on Email (IMAP/SMTP), gateway only
2. Select a provider preset or use Custom
3. Fill in IMAP/SMTP host, port, username, password, TLS settings
4. Click **Connect**

### API Setup
```json
{
  "platform": "email",
  "config": {
    "imapHost": "127.0.0.1", "imapPort": 1143,
    "smtpHost": "127.0.0.1", "smtpPort": 1025,
    "username": "user@proton.me", "password": "your-bridge-password",
    "enableRead": true, "enableSend": true,
    "tls": false, "rejectUnauthorized": false
  }
}
```

### Config Options

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `imapHost` | string | *(required)* | IMAP server hostname |
| `imapPort` | number | 993 (TLS) / 143 | IMAP server port |
| `smtpHost` | string | *(required)* | SMTP server hostname |
| `smtpPort` | number | 465 (TLS) / 587 | SMTP server port |
| `username` | string | *(required)* | Login username (usually email address) |
| `password` | string | *(required)* | Login password or app-specific password |
| `fromAddress` | string | *(username)* | Sender address for outbound mail |
| `enableRead` | boolean | `false` (on in the dashboard) | Poll IMAP for new messages |
| `enableSend` | boolean | `false` | Allow sending via SMTP |
| `mailbox` | string | `INBOX` | IMAP mailbox to monitor |
| `pollIntervalMs` | number | `30000` | Fallback polling interval (ms) |
| `tls` | boolean | `true` | Use TLS encryption |
| `rejectUnauthorized` | boolean | `true` | Reject self-signed TLS certificates |

### Provider Presets

#### ProtonMail Bridge

[ProtonMail Bridge](https://proton.me/mail/bridge) runs a local IMAP/SMTP server for your ProtonMail account.

```bash
# Install
sudo apt install protonmail-bridge    # Debian/Ubuntu
yay -S protonmail-bridge              # Arch (AUR)
brew install --cask protonmail-bridge  # macOS
```

Launch Bridge, sign in, and note the generated credentials (not your Proton password).

| Setting | Value |
|---------|-------|
| IMAP Host / Port | `127.0.0.1` / `1143` |
| SMTP Host / Port | `127.0.0.1` / `1025` |
| TLS | Off |
| Allow Self-Signed | On |

> **Docker**: Use `host.docker.internal` instead of `127.0.0.1`. The `docker-compose.yml` includes `extra_hosts: host.docker.internal:host-gateway` for Linux.

**Headless**: `protonmail-bridge --cli` then `login`, `info` to see credentials.

#### Outlook / Office 365

| Setting | Value |
|---------|-------|
| IMAP Host / Port | `outlook.office365.com` / `993` |
| SMTP Host / Port | `smtp.office365.com` / `587` |
| TLS | On |

> With MFA, generate an **app password** at [Microsoft Account Security](https://account.microsoft.com/security) > App passwords.

#### Yahoo Mail

| Setting | Value |
|---------|-------|
| IMAP Host / Port | `imap.mail.yahoo.com` / `993` |
| SMTP Host / Port | `smtp.mail.yahoo.com` / `465` |
| TLS | On |

> Requires an **app password** from Yahoo Account Security.

#### Fastmail

| Setting | Value |
|---------|-------|
| IMAP Host / Port | `imap.fastmail.com` / `993` |
| SMTP Host / Port | `smtp.fastmail.com` / `465` |
| TLS | On |

> Use an **app password** from Fastmail Settings > Privacy & Security > App Passwords.

### Behavior
- **Inbound**: IMAP IDLE with configurable fallback poll. Messages from own address filtered out.
- **Outbound**: SMTP with threading headers (`In-Reply-To`, `References`).
- **chatId**: Derived from `In-Reply-To` header; when sending, use the recipient email.
- Rate limit: 2 msg/s

---

## Google Chat

1. Create a GCP project, enable **Google Chat API**, create a Chat app
2. Get a Bot Token, add the bot to a space

```json
{
  "platform": "googlechat",
  "config": { "botToken": "ya29...", "spaceId": "spaces/..." }
}
```

- `spaceId` (optional) — Default space to post messages to
- Sends text messages and card messages. It does not receive messages

## Webhook

Generic HTTP bridge for external services. Outbound messages POSTed to a configurable URL; inbound via dedicated endpoint with HMAC-SHA256 verification.

```json
{
  "platform": "webhook",
  "config": { "webhookUrl": "https://your-service.com/hook", "secret": "your-hmac-secret" }
}
```

- `webhookUrl` (optional) — URL to POST outbound messages
- `secret` — HMAC-SHA256 shared secret. Inbound webhooks need it; without one, outbound messages are not signed

### Inbound Webhooks
```
POST /api/v1/webhooks/custom/:integrationId
```

```json
{
  "id": "build-42",
  "senderId": "external-system",
  "senderName": "CI Pipeline",
  "chatId": "channel-1",
  "text": "Build #42 passed",
  "metadata": { "source": "github-actions" }
}
```

Send `X-Webhook-Signature: sha256=<hex digest>`, the HMAC-SHA256 of the body as sent with the `secret`. `id` is optional: with one, a message that is sent again is not processed a second time.

### Outbound Messages
POSTed to `webhookUrl`:
```json
{
  "chatId": "channel-1",
  "text": "Response from SecureYeoman",
  "metadata": {},
  "timestamp": 1707840000000
}
```

Rate limit: 30 msg/s

## iMessage (macOS)

**Requirements**: macOS with Messages.app, Full Disk Access for the process, `osascript` in PATH.

```json
{
  "platform": "imessage",
  "config": { "pollIntervalMs": 5000 }
}
```

- `pollIntervalMs` (default: 5000) — Poll interval for new messages
- `chatDb` (optional) — Custom path to Messages database (default: `~/Library/Messages/chat.db`)
- **Inbound**: Polls `chat.db` at the configured interval
- **Outbound**: AppleScript via Messages.app
- **chatId**: Recipient phone number or Apple ID email
- Rate limit: 5 msg/s

## Google Calendar

> **Dashboard**: Connections > Integrations > **Productivity** tab

**Requirements**: GCP project with Calendar API enabled, OAuth2 credentials.

```json
{
  "platform": "googlecalendar",
  "config": {
    "accessToken": "ya29.a0...", "refreshToken": "1//0d...",
    "calendarId": "primary"
  }
}
```

- `calendarId` (default: `primary`) — Calendar to poll
- `pollIntervalMs` (default: 60000) — Polling interval
- **Env vars**: `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`
- **Inbound**: Polls for new/updated events
- **Outbound**: Creates events via Quick Add API (natural language)
- Rate limit: 10 req/s

> **Docker users:** See the [Gmail Prerequisites note](#prerequisites) — the same `--env-file` requirement applies.

## Notion

**Requirements**: Notion internal integration token from notion.so/my-integrations. Share target databases/pages with the integration.

```json
{
  "platform": "notion",
  "config": { "apiKey": "ntn_...", "databaseId": "your-database-id" }
}
```

- `databaseId` (optional) — Specific database to poll; omit to search workspace
- `pollIntervalMs` (default: 60000) — Polling interval
- **Inbound**: Polls for recently updated pages
- **Outbound**: Creates new page in configured database
- Rate limit: 3 req/s (Notion has strict rate limits)

## GitLab

**Requirements**: PAT with `api` scope, webhook secret token.

```json
{
  "platform": "gitlab",
  "config": {
    "personalAccessToken": "glpat-...", "webhookSecret": "your-secret",
    "gitlabUrl": "https://gitlab.com"
  }
}
```

- `gitlabUrl` (default: `https://gitlab.com`) — For self-hosted instances

### Webhook Setup
1. Project > Settings > Webhooks
2. URL: `https://your-secureyeoman.example.com/api/v1/webhooks/gitlab/<integration-id>`
3. Set Secret Token to match `webhookSecret`
4. Select events: Push, Merge Request, Issues, Note

- **chatId format**: `namespace/project/issues/123` or `namespace/project/merge_requests/456`
- Rate limit: 10 req/s

## Twitter / X

**Requirements**: Twitter Developer account, Project + App with **Read and Write** permissions.

> **API tier note**: Free tier allows ~1 mention lookup/15min and ~17 posts/24h. Default poll interval is 300s. Upgrade to Basic/Pro tier for heavier workloads.

1. Create project and app at [developer.twitter.com](https://developer.twitter.com)
2. Copy **Bearer Token**, generate **Access Token & Secret**

```json
{
  "platform": "twitter",
  "config": {
    "bearerToken": "AAAA...",
    "apiKey": "...", "apiKeySecret": "...",
    "accessToken": "...", "accessTokenSecret": "..."
  }
}
```

**Read-only mode** (mention monitoring only): `{ "bearerToken": "AAAA..." }`

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `bearerToken` | string | *(required)* | App-only Bearer Token for reading mentions |
| `apiKey` | string | *(optional)* | OAuth 1.0a Consumer Key |
| `apiKeySecret` | string | *(optional)* | OAuth 1.0a Consumer Secret |
| `accessToken` | string | *(optional)* | OAuth 1.0a Access Token |
| `accessTokenSecret` | string | *(optional)* | OAuth 1.0a Access Token Secret |
| `pollIntervalMs` | number | `300000` | Mention polling interval (ms) |

- **Inbound**: Polls `GET /2/users/:id/mentions` with `sinceId` tracking
- **Outbound**: Reply tweet via OAuth 1.0a (throws if credentials absent)
- **chatId**: The tweet ID to reply to
- Rate limit: ~2 posts/min

---

## MCP servers of others

The **MCP** tab of the Connections page lists entries for Home Assistant, Coolify (MetaMCP), Device Control, ElevenLabs, Meilisearch, Qdrant, Linear and others, and has a form for your own.

> Connecting one only stores its address or command and its settings. Neither server starts such an MCP server or asks it for its tools, so chat does not get them. To use such a server today, connect it to another MCP client.

---

## Obsidian Vault

No dedicated integration needed — use built-in MCP filesystem tools.

```bash
MCP_EXPOSE_FILESYSTEM=true
MCP_ALLOWED_PATHS=/path/to/your/ObsidianVault
```

**Tools**: `fs_read`, `fs_write`, `fs_list`, `fs_search`

For chat, also turn on **Filesystem** for the MCP server and for the personality. To let the assistant recall notes without reading files, store them with `knowledge_store` and query with `knowledge_search`.

---

## API Reference

### List Platforms
```
GET /api/v1/integrations/platforms
```

### CRUD Operations
```
GET    /api/v1/integrations
POST   /api/v1/integrations
GET    /api/v1/integrations/:id
PUT    /api/v1/integrations/:id
DELETE /api/v1/integrations/:id
```

### Lifecycle
```
POST /api/v1/integrations/:id/start
POST /api/v1/integrations/:id/stop
POST /api/v1/integrations/:id/test
POST /api/v1/integrations/:id/reload     # gateway only
```

### Messages
```
GET  /api/v1/integrations/:id/messages     # gateway only
POST /api/v1/integrations/:id/messages
```

### Webhooks (gateway only)
```
POST /api/v1/webhooks/github/:id
POST /api/v1/webhooks/gitlab/:id
POST /api/v1/webhooks/jira/:id
POST /api/v1/webhooks/azure/:id
POST /api/v1/webhooks/custom/:id
```

---

## MCP Service (`@secureyeoman/mcp`)

The MCP service is a standalone MCP server exposing SecureYeoman's capabilities as MCP tools, resources, and prompts. Supports Claude Desktop (stdio) and API access (Streamable HTTP at `/mcp/v1`).

### Prerequisites
- A running SecureYeoman core instance

### Quick Start

The MCP service signs in to core with `MCP_CORE_API_KEY`, a key of at least 32 characters that you give to both services. Docker Compose generates one on first boot and shares it. Without Compose, generate one with `openssl rand -hex 32` and set the same value for core and for the MCP service, which does not start without it or with a shorter one.

```bash
# Local development
npm run dev:mcp

# Docker (core + dashboard + MCP)
docker compose --env-file .env.dev --profile dev up -d

# Docker (MCP only, for a core that already runs)
docker compose --env-file .env.dev --profile mcp up -d
```

> In Docker, `MCP_CORE_URL` is automatically set to `http://sy-core:18789`. Do not override it in `.env.dev`.

**Claude Desktop** (`~/.config/claude/claude_desktop_config.json`):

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

### Verify

```bash
curl http://localhost:3001/health                                       # MCP service
curl -H "Authorization: Bearer $TOKEN" http://localhost:18789/api/v1/mcp/servers  # Core registration
```

### Configuration

| Variable | Default | Description |
|----------|---------|-------------|
| `MCP_ENABLED` | `true` | Master kill switch |
| `MCP_PORT` | `3001` | HTTP server port |
| `MCP_HOST` | `127.0.0.1` | Bind address |
| `MCP_TRANSPORT` | `streamable-http` | Transport: `stdio`, `streamable-http` |
| `MCP_AUTO_REGISTER` | `true` | Auto-register with core on startup |
| `MCP_CORE_URL` | `http://127.0.0.1:18789` | Core gateway URL |
| `MCP_CORE_API_KEY` | *(required)* | Key to sign in to core with; the same value there, at least 32 characters |
| `MCP_EXPOSE_FILESYSTEM` | `false` | Enable filesystem tools |
| `MCP_ALLOWED_PATHS` | *(empty)* | Comma-separated allowed fs paths |
| `MCP_RATE_LIMIT_PER_TOOL` | `30` | Max tool calls/second/tool |
| `MCP_LOG_LEVEL` | `info` | Log level |

### Available Tools

| Category | Tools | Description |
|----------|-------|-------------|
| **Brain** | `knowledge_search`, `knowledge_get`, `knowledge_store`, `memory_recall` | Search and manage knowledge base and memories |
| **Tasks** | `task_create`, `task_list`, `task_get`, `task_cancel` | Create and manage agent tasks |
| **System** | `system_health`, `system_metrics`, `system_config` | Monitor system health and configuration |
| **Integrations** | `integration_list`, `integration_send`, `integration_status` | Manage platform integrations |
| **Soul** | `personality_get`, `personality_switch`, `skill_list` | Read and switch personalities, list skills |
| **Audit** | `audit_query`, `audit_verify`, `audit_stats` | Query and verify the audit chain |
| **Filesystem** | `fs_read`, `fs_write`, `fs_list`, `fs_search` | File operations (opt-in, path-restricted) |

These are the basic tools; [Tool guides](../tools/README.md) and the guides next to this one describe more.

> The MCP service signs in to core with few rights: brain, soul, integrations and MCP. Core refuses its requests for tasks, for metrics, for the audit log, and for switching the personality, so `task_*`, `system_metrics`, `audit_*`, `personality_switch` and the `secureyeoman://audit/…` resources fail.

### Available Resources

| URI | Description |
|-----|-------------|
| `secureyeoman://knowledge/all` | All knowledge entries |
| `secureyeoman://knowledge/{id}` | Single knowledge entry by ID |
| `secureyeoman://personality/active` | Active personality profile |
| `secureyeoman://personality/{id}` | Specific personality by ID |
| `secureyeoman://config/current` | Current system configuration (secrets redacted) |
| `secureyeoman://audit/recent` | Recent audit log entries |
| `secureyeoman://audit/stats` | Audit statistics |

`secureyeoman://personality/{id}` needs `sy-core`: the gateway has no route for a single personality.

### Available Prompts

| Prompt | Description |
|--------|-------------|
| `secureyeoman:compose-prompt` | Compose a system prompt from personality and skills |
| `secureyeoman:plan-task` | Plan a multi-step agent task |
| `secureyeoman:analyze-code` | Analyze code for quality and issues |
| `secureyeoman:review-security` | Review code or config for security concerns |

### Security

- The service has core check the token of every caller (`POST /api/v1/auth/verify`): it must be valid and give the right to execute MCP tools (`mcp:execute`)
- Every tool call is reported to the audit log of core. The gateway refuses these records; the MCP service then writes a line to its own log. `sy-core` stores them
- Tool outputs passed through a secret-redactor (strips tokens, keys, passwords)
- Filesystem tools disabled by default; require an explicit path allowlist
- Input validation detects SQL injection, command injection, XSS, and template injection
- Rate limiting applied per-tool (default: 30 calls/second)

### Troubleshooting

**MCP service can't connect to core:**
- Verify core is running: `curl http://localhost:18789/health`
- Check `MCP_CORE_URL` matches core's actual address
- In Docker, use `http://sy-core:18789` (not `localhost`)

**Authentication failures:**
- Ensure `MCP_CORE_API_KEY` has the same value for core and for the MCP service, and at least 32 characters

**Auto-registration not working:**
- Set `MCP_AUTO_REGISTER=true` (default)
- Check core logs for errors on `POST /api/v1/mcp/servers`

**Filesystem tools not available:**
- Set `MCP_EXPOSE_FILESYSTEM=true` and `MCP_ALLOWED_PATHS=/path/one,/path/two`
