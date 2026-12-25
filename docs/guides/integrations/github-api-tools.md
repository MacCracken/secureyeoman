# GitHub API MCP Tools

SecureYeoman can read and write to GitHub — listing repositories, managing issues and pull requests, and posting comments — through the connected GitHub OAuth account.

These steps are for the gateway (released binaries, published container image). `sy-core`, which
`Dockerfile` and `docker-compose.yml` build, has the same routes under `/api/v1/github`, but no
sign-in with GitHub yet and no tools in chat: see [GitHub with sy-core](#github-with-sy-core).

## Prerequisites

1. **GitHub OAuth app configured** — set `GITHUB_OAUTH_CLIENT_ID` and `GITHUB_OAUTH_CLIENT_SECRET` in your `.env` file.
2. **GitHub account connected** — in the dashboard, go to Connections → Integrations → OAuth and click **Connect** at GitHub.
3. **GitHub API tools enabled** — go to Connections → MCP → YEOMAN MCP → Connected Account Tools → enable **GitHub**.
4. **Per-personality toggle enabled** — in the Personality Editor → Body - Endowments → MCP Connections → Connected Account Tools → enable **GitHub** for the personality that should have access.

## Available Tools

| Tool | Description |
|---|---|
| `github_profile` | Get connected account info, access mode, and scopes |
| `github_list_repos` | List the authenticated user's repositories |
| `github_get_repo` | Get details for a specific repository |
| `github_list_prs` | List pull requests for a repository |
| `github_get_pr` | Get a specific pull request |
| `github_list_issues` | List issues for a repository |
| `github_get_issue` | Get a specific issue |
| `github_create_issue` | Create a new issue (auto + draft mode) |
| `github_create_pr` | Create a pull request (auto mode only; draft returns preview) |
| `github_comment` | Post a comment on an issue or PR (auto mode only) |
| `github_list_ssh_keys` | List SSH keys registered on the account |
| `github_add_ssh_key` | Add an existing SSH public key to the account (auto mode; draft returns preview) |
| `github_delete_ssh_key` | Remove an SSH key by ID (auto mode only) |
| `github_setup_ssh` | Generate an ed25519 key pair where the MCP service runs and register it with GitHub (auto mode; in draft mode nothing is done) |
| `github_rotate_ssh_key` | Replace the key of `github_setup_ssh` (generate new, revoke old; auto mode only) |
| `github_create_repo` | Create a new repository (auto mode; draft returns preview) |
| `github_fork_repo` | Fork an existing repository (auto mode; draft returns preview) |
| `github_sync_fork` | Sync a fork branch with upstream (auto mode; draft returns preview) |

## Access Modes

The personality's integration access mode controls what the AI can do:

| Mode | Description |
|---|---|
| **suggest** | Read-only: list repos, read issues and PRs. No write operations. |
| **draft** | Read + create issues. New PRs, repositories, forks, fork syncs and SSH keys return a preview JSON for human review. Comments and deleting SSH keys are blocked. |
| **auto** | Full access: everything in the table above. |

Without a setting, the mode is **suggest**. Set it in the Personality Editor → Body - Endowments → Integration Access → find the GitHub account row → select a mode. The mode of the active personality counts.

## SSH Key Management

You can have the AI generate and manage SSH keys for GitHub push/pull directly from the container:

### Setting up SSH for the first time

```
User: Set up SSH access to GitHub for this container
AI: [calls github_setup_ssh with title "secureyeoman-container"]
Result: SSH key registered with GitHub (id: 12345). Private key written to ~/.ssh/yeoman_github_ed25519.
```

Then update your remote URLs:
```bash
git remote set-url origin git@github.com:myorg/myrepo.git
```

### Key persistence across restarts

The key is a file in the home directory of the MCP service. With `sy-core`, the service also leaves an encrypted copy with the server and writes it back at its next start. This needs two settings:

- `MCP_CORE_API_KEY` in both services. The containers of this repository make it themselves.
- `SECUREYEOMAN_TOKEN_SECRET` (32 characters or more) for the MCP service, which encrypts the copy with it. Keep the value: without it the copy cannot be read. With `docker-compose.yml`, put it into `.env.dev`.

The TypeScript gateway refuses the copy, because the role of the MCP service may not write secrets there. The answer of the tool says when the key was not copied to SecretsManager.

Without a copy, and with a home directory that does not outlive the container, the key is gone after a new start: run `github_setup_ssh` again, or `github_rotate_ssh_key` with `old_key_id` to revoke the old key as well. The ID of the old key is in the answer of `github_list_ssh_keys`; the note that the tool keeps of it is lost with the directory.

### Rotating a key

```
User: Rotate the container SSH key
AI: [calls github_rotate_ssh_key with title "secureyeoman-container-2"]
Result: SSH key rotated. New key id: 67890. Old key 12345 revoked from GitHub.
```

### Required OAuth scope

SSH key management requires the `admin:public_key` scope. If your account was connected without this scope, reconnect it to grant the scope.

## Fork Syncing

Use `github_sync_fork` to bring a branch of your fork up to date with the branch of the same name in its upstream repository. Core calls GitHub's `POST /repos/{owner}/{repo}/merge-upstream`.

```
User: Sync my fork of octocat/hello-world with upstream
AI: [calls github_sync_fork with owner="myuser", repo="hello-world", base="main"]
```

GitHub answers whether it merged, fast-forwarded or had nothing to do (`merge_type`), and refuses when there are conflicts.

### Draft mode

In **draft** mode the sync is not performed — a preview object is returned instead:

```json
{
  "preview": true,
  "message": "GitHub mode is \"draft\" — the fork sync has NOT been performed. Review the details below and sync manually if approved.",
  "owner": "myuser",
  "repo": "hello-world",
  "base": "main"
}
```

In **suggest** mode the tool is blocked entirely (403).

## OAuth Scopes

The GitHub OAuth flow requests the following scopes:
- `read:user` — read profile info
- `user:email` — read email address
- `repo` — full repository access (private + public)
- `public_repo` — public repository write access
- `admin:public_key` — manage SSH keys on the account

## Reconnecting for Write Access

If `github_create_issue` or `github_comment` return a scope error:

1. Go to Connections → Integrations → OAuth
2. Click **Disconnect** next to your GitHub account
3. Click **Connect** at GitHub again
4. Authorize all requested permissions on GitHub's consent screen

## Diagnostics

Use `github_profile` to check your current access configuration:

```
User: What GitHub account is connected?
AI: [calls github_profile]
{
  "login": "octocat",
  "mode": "auto",
  "scopes": "read:user,user:email,repo,public_repo,admin:public_key",
  ...
}
```

If `mode` shows `suggest` and you expected `auto`, check the Integration Access setting in the Personality Editor.

## GitHub with sy-core

`sy-core` answers `501` to the sign-in with GitHub. Its routes under `/api/v1/github` take one of these instead:

- the environment variable `GITHUB_TOKEN`, a personal access token
- a stored GitHub integration with `accessToken` or `personalAccessToken` in its `config`

The access modes are the same. The chat of `sy-core` does not call tools, but a program can use the routes, and so can an MCP client through the MCP service.
