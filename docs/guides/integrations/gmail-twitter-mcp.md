# Guide: Gmail & Twitter MCP Tools

SecureYeoman exposes native Gmail and Twitter/X API tools to your AI personality through the YEOMAN
MCP server. This means the personality can read emails, compose drafts, search tweets, post, like,
and retweet — all without browser automation, and all subject to the access mode you configure.

> **Two servers.** The gateway is what the released binaries and the published container image
> contain. `sy-core` is what `Dockerfile` and `docker-compose.yml` in this repository build. The
> chat of the gateway uses the tools. The chat of `sy-core` does not call tools yet; other MCP
> clients can use them with it. `sy-core` cannot sign in to Google (`501`): see
> [Gmail with sy-core](#gmail-with-sy-core).

## Prerequisites

| Service | Requirement |
|---------|------------|
| Gmail | A Google Cloud project with Gmail API enabled and OAuth credentials configured (see setup below) |
| Twitter/X | A Twitter Developer App with OAuth 1.0a credentials, **or** an OAuth 2.0 user-context access token |

---

## Google Cloud Console Setup (Gmail)

This section is for **operators** deploying the gateway. Each step is required before users can
connect Gmail accounts.

### 1 — Create or select a GCP project

Go to [console.cloud.google.com](https://console.cloud.google.com) and create a new project (or
use an existing one).

### 2 — Enable the Gmail API

1. Navigate to **APIs & Services → Library**.
2. Search for **Gmail API** and click it.
3. Click **Enable**.

> Without this step, all Gmail tool calls will return 403 errors even with correct OAuth tokens.

### 3 — Configure the OAuth consent screen

1. Go to **APIs & Services → OAuth consent screen**.
2. Choose **External** (or Internal if this is a Google Workspace org).
3. Fill in App name, support email, and developer contact.
4. On the **Scopes** step, click **Add or Remove Scopes** and add **all** of the following:
   - `openid`
   - `email`
   - `profile`
   - `https://www.googleapis.com/auth/gmail.readonly`
   - `https://www.googleapis.com/auth/gmail.compose`
   - `https://www.googleapis.com/auth/gmail.send`
   - `https://www.googleapis.com/auth/gmail.modify`

   > **Important**: Every scope the app requests at runtime must be listed here. If even one scope
   > is missing from the consent screen, Google will show "Something went wrong. Try again." when
   > the user clicks Continue — even if they are already a listed test user.
5. Save and continue through remaining steps.

> **Testing vs Production**: While your app is in **Testing** mode (default), only explicitly added
> test users can authorize it. See step 5 below. For production use, you must submit for Google
> verification, which is required before unrecognized users can grant Gmail scopes.

### 4 — Create OAuth 2.0 credentials

1. Go to **APIs & Services → Credentials**.
2. Click **+ Create Credentials → OAuth client ID**.
3. Application type: **Web application**.
4. Under **Authorized redirect URIs**, add **all** of the following (replace `<BASE_URL>` with
   your `OAUTH_REDIRECT_BASE_URL` value from `.env`):

   ```
   <BASE_URL>/api/v1/auth/oauth/google/callback
   <BASE_URL>/api/v1/auth/oauth/gmail/callback
   ```

   Example for a local installation:
   ```
   http://localhost:18789/api/v1/auth/oauth/google/callback
   http://localhost:18789/api/v1/auth/oauth/gmail/callback
   ```

   Example for a server with a domain:
   ```
   https://assistant.example.com/api/v1/auth/oauth/google/callback
   https://assistant.example.com/api/v1/auth/oauth/gmail/callback
   ```

   > **Why two URIs?** SecureYeoman uses **separate OAuth providers** for generic Google sign-in
   > (`/google/callback`) and Gmail-scoped access (`/gmail/callback`). Both must be registered or
   > one of the flows will fail with `redirect_uri_mismatch`.

5. Click **Create**, then copy the **Client ID** and **Client Secret**.

### 5 — Add test users (Testing mode only)

If your app is still in **Testing** mode on the OAuth consent screen, only listed test users can
authorize it. If the authorizing account is not in the list, Google shows "Something went wrong.
Try again." after clicking Continue on the unverified-app warning screen.

1. Go to **APIs & Services → OAuth consent screen**.
2. Scroll to **Test users**.
3. Click **+ Add Users** and enter the Gmail address of every account that needs access.
4. Save.

> **Also check scopes**: "Something went wrong. Try again." appears for both missing test users AND
> missing scopes. If you've already added the user, verify that all four Gmail scopes are on the
> consent screen (see step 3 above).

> Once you publish the app (verified status), test user restrictions are lifted and any Google
> account can authorize.

### 6 — Configure SecureYeoman environment

Add the credentials to your `.env` (or `.env.dev`):

```env
GOOGLE_OAUTH_CLIENT_ID=your-client-id.apps.googleusercontent.com
GOOGLE_OAUTH_CLIENT_SECRET=your-client-secret
OAUTH_REDIRECT_BASE_URL=https://your-domain.com
```

The client ID and secret can also be entered in the dashboard, under **Connections > Integrations >
OAuth**. To use other credentials for Gmail than for Google sign-in, set `GMAIL_OAUTH_CLIENT_ID` and
`GMAIL_OAUTH_CLIENT_SECRET`.

`OAUTH_REDIRECT_BASE_URL` must exactly match the base of the redirect URIs registered in step 4
(no trailing slash).

### 7 — Connect a Gmail account

1. Open `<BASE_URL>/api/v1/auth/oauth/gmail` in the browser. The dashboard has no button for it:
   Google in the **OAuth** tab is the generic sign-in without Gmail scopes, and **Connect Gmail** in
   the **Email** tab asks for an access token, which the tools of the gateway do not use.
2. Choose the account and grant the permissions.
3. The account now appears under **Connections → Integrations → OAuth**, in **Connected Accounts**,
   with its email address.

### Gmail with sy-core

`sy-core` uses a Gmail access token from the environment variable `GMAIL_OAUTH_TOKEN`, or the one of
an enabled Gmail integration (**Connections → Integrations → Email → Connect Gmail**, or the field
`accessToken` in the API). It does not renew the token: when it has expired, you
have to replace it.

---

## Enabling the Tools

Access is gated at **two levels**. Both must be enabled for the personality to use the tools.

### Level 1 — Global (Connections → MCP)

1. Go to **Connections → MCP**.
2. Click on **YEOMAN MCP** to expand it.
3. Under **Connected Account Tools**, toggle on **Gmail** and/or **Twitter / X**.

When the global toggle is off, personality-level toggles are greyed out.

### Level 2 — Per-Personality (Body → MCP Connections)

1. Go to **Personality** and edit a personality.
2. Open **Body - Endowments → MCP Connections**, switch on **Enable MCP connections** and select
   **YEOMAN MCP**.
3. Under **Connected Account Tools**, toggle on **Gmail** and/or **Twitter / X**.

> Tools only appear in the AI's context when **both** the global and per-personality toggles are on.

## Access Modes

The integration access mode (set in the personality editor, **Body - Endowments → Integration Access**) controls
what each tool is allowed to do. The server enforces it on every write route, from the active
personality's entry for the credentials in use; with no entry the mode is `suggest`. In `sy-core`,
credentials can also come from environment variables (`GMAIL_OAUTH_TOKEN`, `TWITTER_BEARER_TOKEN`).
They have no integration id, so their entry uses the platform name as its id (`gmail`, `twitter`).

### Gmail

| Mode | Allowed | Blocked |
|------|---------|---------|
| `auto` | list, read, thread, draft, send | — |
| `draft` | list, read, thread, draft | send |
| `suggest` | list, read, thread | draft, send |

### Twitter

| Mode | Allowed | Blocked |
|------|---------|---------|
| `auto` | search, profile, read timeline, post, like, retweet, unretweet, media upload | — |
| `draft` | search, profile, read, post (returns preview only) | like, retweet, unretweet, media upload |
| `suggest` | search, profile, read timeline | all write operations |

> **Twitter draft mode** — Because Twitter has no native draft API, in `draft` mode the
> `twitter_post_tweet` tool returns a preview JSON `{ draftMode: true, preview: {...} }` without
> actually posting. The personality should show the preview to the user and ask for confirmation.

## Available Tools

### Gmail Tools

| Tool | Description |
|------|-------------|
| `gmail_profile` | Get connected account email, mode, message/thread counts |
| `gmail_list_messages` | List messages with Gmail search syntax (`is:unread`, `from:alice@...`) |
| `gmail_read_message` | Read full message content by ID (headers + body + labels) |
| `gmail_read_thread` | Read all messages in a thread (full conversation chain) |
| `gmail_list_labels` | List all labels including system labels (INBOX, SENT, TRASH) |
| `gmail_compose_draft` | Create a draft (not sent — requires human review) |
| `gmail_send_email` | Send email immediately (`auto` mode only) |

### Twitter Tools

| Tool | Description |
|------|-------------|
| `twitter_profile` | Get authenticated account profile (requires user-context auth) |
| `twitter_search` | Search recent tweets (supports search operators) |
| `twitter_get_tweet` | Get a single tweet by ID |
| `twitter_get_user` | Look up a Twitter user by username |
| `twitter_get_mentions` | Get mentions of the authenticated account |
| `twitter_get_timeline` | Get the authenticated account's home timeline |
| `twitter_post_tweet` | Post a tweet (or preview in draft mode); accepts optional `mediaIds` |
| `twitter_like_tweet` | Like a tweet (`auto` mode only) |
| `twitter_retweet` | Retweet a tweet (`auto` mode only) |
| `twitter_unretweet` | Undo a retweet (`auto` mode only) |
| `twitter_upload_media` | Upload an image or video, returns `mediaId` (gateway, OAuth 1.0a and `auto` mode only) |

## Twitter Authentication

Twitter tools require credentials in the integration config. The gateway supports two authentication
methods. `sy-core` supports the OAuth 2.0 token and the bearer token, but not OAuth 1.0a; with it,
everything that acts as the account needs `oauth2AccessToken`, and media upload answers `501`.

### OAuth 1.0a (full access including media upload)

Configure all four fields: `apiKey`, `apiKeySecret`, `accessToken`, `accessTokenSecret`.
Optionally add a `bearerToken` for the read-only client.

- Supports all operations including `twitter_upload_media`
- Required for media upload — Twitter's v1.1 media endpoint does not accept OAuth 2.0 tokens

### OAuth 2.0 User-Context Token (alternative for v2 endpoints)

Configure `oauth2AccessToken` (and optionally `oauth2RefreshToken` for storage).

- Supports all Twitter API v2 operations: profile, timeline, search, post, like, retweet
- **Does not support media upload** — `twitter_upload_media` will return a 400 error with a clear message
- The refresh token is only stored. When the access token has expired, you have to replace it

### Read-only (bearer token only)

Configure only `bearerToken`.

- Supports search, single tweet lookup, user lookup
- No user-context operations (profile, mentions, timeline, posting)

### Credential Priority

For everything that acts as the account, the gateway takes the OAuth 2.0 access token if there is one,
otherwise the OAuth 1.0a fields. For search and lookups it takes the bearer token if there is one.

> Media upload uses the same choice. With an OAuth 2.0 access token in the integration, the upload is
> made with that token, which Twitter does not accept there, even if the OAuth 1.0a fields are also
> filled in. Leave `oauth2AccessToken` empty to upload media.

Add credentials when creating the Twitter integration in **Connections → Integrations**.

### Media Upload Workflow

```
1. twitter_upload_media  →  { mediaId: "1234567890" }
2. twitter_post_tweet    →  { text: "Check this out!", mediaIds: ["1234567890"] }
```

The `twitter_upload_media` tool accepts either:
- `url` — a publicly accessible URL the backend will fetch
- `data` — base64-encoded file bytes

Give the type of the file in `mimeType`, for example `image/jpeg`, `image/png`, `image/gif` or `video/mp4`.

> **Important**: Media upload requires OAuth 1.0a credentials and `auto` mode. Attempting to upload
> with only an OAuth 2.0 token returns HTTP 400 with a clear explanation.

## Soul Prompt Awareness

When Gmail or Twitter is connected, the gateway adds the available tool names to the personality's
system prompt, filtered by the integration's access mode. For example (shortened):

```
### Connected Integrations
The following integrations are available to you with their permission modes:

- **user@example.com** (gmail) — **draft**: …. MCP tools: gmail_profile, gmail_list_messages, …
- **My Twitter** (twitter) — **auto**: …. MCP tools: twitter_profile, twitter_search, …
```

This tells the personality exactly which actions it can take without needing to probe tool
availability at runtime.

## Security Considerations

- Gmail tools proxy through `/api/v1/gmail/*`; Twitter through `/api/v1/twitter/*`. Both require
  an authenticated session (the logged-in dashboard user).
- The gateway renews the Gmail token by itself.
- Twitter API rate limits are enforced server-side by the Twitter API itself. The personality
  should be aware of this and avoid bulk operations.
- Neither Gmail nor Twitter tokens are ever exposed to the MCP client or the AI model directly —
  all API calls are made server-side.

## Reference

- [ADR 009 — Integrations & Platforms](../../adr/009-integrations-and-platforms.md)
- Switches of the MCP tools: `packages/core/src/mcp/tool-switches.ts`
- Gmail routes: `packages/core/src/integrations/gmail/gmail-routes.ts`, `crates/sy-core/src/routes/gmail.rs`
- Twitter routes: `packages/core/src/integrations/twitter/twitter-routes.ts`, `crates/sy-core/src/routes/twitter.rs`
