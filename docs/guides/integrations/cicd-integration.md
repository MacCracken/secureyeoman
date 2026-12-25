# CI/CD Integration Guide

Agents can trigger and monitor builds across GitHub Actions, Jenkins, GitLab CI, and Northflank,
and your CI/CD platforms can send inbound events that start workflow definitions.

> The tools are part of the MCP service. Chat uses them only with the gateway (released binaries,
> published container image). The inbound endpoint and the step types `ci_trigger` and `ci_wait`
> are only in the gateway too; `sy-core`, which `Dockerfile` and `docker-compose.yml` build, does
> not have them.

---

## Overview

```
Agent ──────► MCP Tools ──────► GitHub Actions / Jenkins / GitLab / Northflank
                                         │
   Inbound webhook ◄────────────────────┘
   (normalised CiEvent)
         │
   WorkflowEngine ──► matching event-triggered workflow
```

**21 MCP tools** let agents list jobs, trigger builds, poll status, cancel runs, and
fetch logs for all four platforms.

**2 workflow step types** (`ci_trigger`, `ci_wait`) let workflow DAGs dispatch CI jobs
and block until they complete.

**4 built-in workflow templates** show CI/CD automation patterns.

---

## Quick Start — GitHub Actions in 5 Minutes

### 1. Enable GitHub Actions tools

Set these for the MCP service and restart it:

```bash
MCP_EXPOSE_GITHUB_ACTIONS=true
GITHUB_TOKEN=<token with the repo and workflow scopes>
```

Then, in the dashboard → **Connections** → **MCP** → **YEOMAN MCP** → **CI/CD Platforms**, toggle
**GitHub Actions** on. Also switch on **CI/CD Platforms** for the personality, in its editor under
**Body - Endowments** → **MCP Connections** → **Infrastructure Tools**. The tools are offered in chat
only while both switches are on.

### 2. Ask the agent to list your workflows

```
List the GitHub Actions workflows in the myorg/myrepo repository.
```

The agent calls `gha_list_workflows` and returns a list of `.yml` workflow files.

### 3. Trigger a workflow

```
Dispatch the ci.yml workflow on the main branch of myorg/myrepo with ENV=staging.
```

The agent calls `gha_dispatch_workflow` and the GitHub Actions workflow starts.

---

## Platform Setup

The settings below are environment variables of the MCP service. For chat, each platform
also needs its switch in the dashboard (**Connections** → **MCP** → **YEOMAN MCP** → **CI/CD Platforms**),
and the personality needs the switch **CI/CD Platforms** in its editor.

### GitHub Actions

| Variable | Description |
|----------|-------------|
| `MCP_EXPOSE_GITHUB_ACTIONS` | Enable `gha_*` tools (default: `false`) |

**Auth:** The token in `GITHUB_TOKEN`, or else `GH_TOKEN`, of the MCP service. The GitHub
account connected under Connections → Integrations → OAuth is not used.

**Available tools:**
- `gha_list_workflows` — list workflow definitions in a repo
- `gha_dispatch_workflow` — trigger a `workflow_dispatch` event
- `gha_list_runs` — list recent runs (filter by branch/status)
- `gha_get_run` — get run details and status
- `gha_cancel_run` — cancel a queued/running run
- `gha_get_run_logs` — get a signed download URL for run logs

---

### Jenkins

| Variable | Description |
|----------|-------------|
| `MCP_EXPOSE_JENKINS` | Enable `jenkins_*` tools (default: `false`) |
| `JENKINS_URL` | Jenkins server base URL (e.g. `https://ci.example.com`) |
| `JENKINS_USERNAME` | Username for Basic Auth |
| `JENKINS_API_TOKEN` | API token for Basic Auth (not the password) |

**Auth:** HTTP Basic — `username:apiToken`. Generate a token in Jenkins →
User → Configure → API Token → Add new Token.

**Available tools:**
- `jenkins_list_jobs` — list all jobs with name, URL, and color (build status)
- `jenkins_trigger_build` — trigger a build (with optional parameters)
- `jenkins_get_build` — get build details (result, duration, timestamp)
- `jenkins_get_build_log` — fetch console text log
- `jenkins_queue_item` — check queue item status to find the build number

---

### GitLab CI

| Variable | Description |
|----------|-------------|
| `MCP_EXPOSE_GITLAB_CI` | Enable `gitlab_*` tools (default: `false`) |
| `GITLAB_URL` | GitLab server URL (default: `https://gitlab.com`) |
| `GITLAB_TOKEN` | Personal Access Token with `api` scope |

**Create a token:** GitLab → Profile → Access Tokens → add token with `api` scope.

**Available tools:**
- `gitlab_list_pipelines` — list pipelines (filter by ref/status)
- `gitlab_trigger_pipeline` — trigger a new pipeline on a ref with optional variables
- `gitlab_get_pipeline` — get pipeline details and status
- `gitlab_get_job_log` — get job trace/log output
- `gitlab_cancel_pipeline` — cancel a running pipeline

---

### Northflank

| Variable | Description |
|----------|-------------|
| `MCP_EXPOSE_NORTHFLANK` | Enable `northflank_*` tools (default: `false`) |
| `NORTHFLANK_API_KEY` | Northflank API key (create under Account → API Keys) |

**Available tools:**
- `northflank_list_services` — list services in a project
- `northflank_trigger_build` — trigger a build (optional branch/SHA)
- `northflank_get_build` — get build status
- `northflank_list_deployments` — list deployments in a project
- `northflank_trigger_deployment` — redeploy a deployment (optional image tag)

---

## Workflow Templates

The gateway comes with four built-in workflow templates for CI/CD. They are in the list under
**Security → Automations → Workflows**.

### `pr-ci-triage` (manual trigger)

Triggers a GitHub Actions workflow, waits for it, analyses any failure with an agent,
then posts a diagnosis to a webhook.

> The gateway needs `GITHUB_TOKEN` in its own environment, see [`ci_trigger`](#ci_trigger). The
> wait step ends with a timeout after 30 minutes.

**Required inputs:**
```json
{
  "owner": "myorg",
  "repo": "myrepo",
  "ref": "feature/my-branch",
  "workflowId": "ci.yml",
  "webhookUrl": "https://your-service.example.com/ci-result"
}
```

---

### `build-failure-triage` (event trigger: `build.failed`)

An agent reads the log URL, diagnoses the failure, and posts the diagnosis to a webhook.

**Inputs:**
```json
{
  "repo": "myorg/myrepo",
  "branch": "main",
  "logUrl": "https://ci.example.com/job/myrepo/55/console",
  "webhookUrl": "https://your-service.example.com/build-failed"
}
```

> Start this template by hand or through the API with these inputs. The inbound webhook does not
> fit it as it is: no platform sends an event with exactly the name `build.failed`, except
> Northflank if the `type` in its payload says so, and a started workflow gets the event as
> `input.ciEvent`, not as the inputs above. See [Event names](#event-names).

---

### `daily-pr-digest` (schedule: weekdays 09:00)

Fetches the open PRs with the MCP tool `github_list_prs`, summarises them with an agent, and posts
the digest to a webhook.

> It starts by itself only after you have saved it with the inputs below in the `config.input` of its
> trigger, and only while **Workflow Orchestration** is on. See
> [Triggering a Run](../platform-features/workflows.md#automatically).

**Required inputs:**
```json
{
  "owner": "myorg",
  "repo": "myrepo",
  "webhookUrl": "https://hooks.slack.com/services/..."
}
```

---

### `dev-env-provision` (manual trigger)

Starts a dev stack with the MCP tool `docker_compose_up`, asks an agent to seed test data, and
notifies via webhook.

> It needs the [Docker MCP tools](../deployment/docker-mcp-tools.md) and an agent profile with the
> name `default`. Without the profile no test data is added, but the webhook still says `ready`.

**Required inputs:**
```json
{
  "composeDir": "/path/to/project",
  "projectName": "my-app",
  "envUrl": "http://localhost:3000",
  "webhookUrl": "https://hooks.slack.com/services/..."
}
```

---

## Webhook Setup (Inbound Events)

The gateway has an endpoint that normalises CI/CD events and starts matching workflow
definitions.

### Endpoint

```
POST https://your-secureyeoman-host/api/v1/webhooks/ci/:provider
```

Replace `:provider` with: `github`, `jenkins`, `gitlab`, `northflank`, `delta`, `travis`,
`bitbucket`, or `gitea`.

The endpoint needs no sign-in: the proof is the signature or token that the platform sends, so the
[variable of the provider](#environment-variables) has to be set. A delivery that arrives a second
time is acknowledged but starts nothing. The body can have at most 1 MB.

### GitHub Webhooks

1. Go to your GitHub repository → Settings → Webhooks → Add webhook.
2. Set **Payload URL** to `https://your-host/api/v1/webhooks/ci/github`.
3. Set **Content type** to `application/json`.
4. Set **Secret** to the value of `SECUREYEOMAN_WEBHOOK_SECRET` (set in your `.env`).
5. Select events: **Workflow runs**, **Push**, or any events you want to react to.

### Jenkins Webhooks (Generic Webhook Trigger plugin)

1. Install the [Generic Webhook Trigger](https://plugins.jenkins.io/generic-webhook-trigger/) plugin.
2. Set the webhook URL to `https://your-host/api/v1/webhooks/ci/jenkins`.
3. Set `JENKINS_WEBHOOK_TOKEN` in SecureYeoman's `.env` and send it in the header `X-Jenkins-Crumb`.

### GitLab Webhooks

1. Go to project → Settings → Webhooks → Add new webhook.
2. Set **URL** to `https://your-host/api/v1/webhooks/ci/gitlab`.
3. Set **Secret token** to the value of `GITLAB_WEBHOOK_TOKEN` in `.env`.
4. Select **Pipeline events**.

### Northflank Webhooks

1. Go to Northflank → Project → Settings → Webhooks → Add webhook.
2. Set **URL** to `https://your-host/api/v1/webhooks/ci/northflank`.
3. Set `NORTHFLANK_WEBHOOK_SECRET` in `.env` to the shared secret.

### Event Names

A workflow starts when it has a trigger of the type `event` whose `event` is exactly the name of
the incoming event:

| Provider | Name | Example |
|----------|------|---------|
| GitHub | event, and the action if there is one | `push`, `workflow_run.completed` |
| Jenkins | `build.` and the phase in lower case | `build.finalized` |
| GitLab | the event header in lower case with underscores | `pipeline_hook` |
| Northflank | the `type` in the payload | |
| Delta, Gitea | the event header | `push` |
| Travis CI | the `type` in the payload | |
| Bitbucket | the event header with dots instead of colons | `repo.push` |

The workflow gets the event as `input.ciEvent`, with the fields `provider`, `event`, `ref`,
`conclusion`, `runId`, `repoUrl`, `logsUrl`, and `metadata`.

### Environment Variables

| Variable | Description |
|----------|-------------|
| `SECUREYEOMAN_WEBHOOK_SECRET` | HMAC secret for GitHub signature verification |
| `JENKINS_WEBHOOK_TOKEN` | Static token for the header `X-Jenkins-Crumb` |
| `GITLAB_WEBHOOK_TOKEN` | Static token for the header `X-Gitlab-Token` |
| `NORTHFLANK_WEBHOOK_SECRET` | HMAC secret for Northflank signature verification |
| `DELTA_WEBHOOK_SECRET` | Secret for Delta |
| `TRAVIS_WEBHOOK_TOKEN` | Token for Travis CI |
| `BITBUCKET_WEBHOOK_SECRET` | Secret for Bitbucket |
| `GITEA_WEBHOOK_SECRET` | Secret for Gitea |

The variable of a provider is required for its webhooks. If it is not set, the endpoint answers
`503` and says which one is missing.

---

## CI/CD Workflow Step Types

For advanced DAG workflows, use `ci_trigger` and `ci_wait` step types.

### `ci_trigger`

Dispatches a CI/CD job and returns immediately.

```json
{
  "id": "trigger",
  "type": "ci_trigger",
  "name": "Trigger CI",
  "config": {
    "provider": "github-actions",
    "owner": "{{input.owner}}",
    "repo": "{{input.repo}}",
    "ref": "{{input.ref}}",
    "workflowId": "ci.yml",
    "inputs": { "ENV": "staging" }
  },
  "dependsOn": []
}
```

**Supported providers:** `github-actions`, `gitlab` (with `projectId` instead of `owner`, `repo`
and `workflowId`)

**Auth:** the environment of the gateway, not of the MCP service: `GITHUB_TOKEN`, or else
`GH_TOKEN`; `GITLAB_TOKEN` and, for a server of your own, `GITLAB_URL` (default:
`https://gitlab.com`).

**Returns:** `{ runId, url, status: "queued", ... }`

> **Note:** GitHub does not return a run ID when a workflow is dispatched. The step waits up to a
> minute until GitHub lists a new run of this workflow and branch, and returns the ID of that one.
> When somebody else starts the same workflow on the same branch at that moment, it can be theirs.
> If no run appears, `runId` is empty and `ci_wait` fails.

### `ci_wait`

Polls until the run reaches a terminal state.

```json
{
  "id": "wait",
  "type": "ci_wait",
  "name": "Wait for CI",
  "config": {
    "provider": "github-actions",
    "owner": "{{input.owner}}",
    "repo": "{{input.repo}}",
    "runId": "{{steps.trigger.output.runId}}",
    "pollIntervalMs": 15000,
    "timeoutMs": 1800000
  },
  "dependsOn": ["trigger"]
}
```

**Returns:** `{ status, conclusion, logs_url, durationMs }`

**Conclusion values:** the ones of the platform, for GitHub for example `success`, `failure`,
`cancelled`, `skipped`, `timed_out`. For GitLab it is the status of the pipeline.

---

## Inner-Loop Patterns

### "Run CI, then open a PR" agent loop

Give an agent a prompt like:

```
Trigger the ci.yml workflow of myorg/myrepo on the feature/auth-refactor branch and check the result.
If CI passes, open a PR. If CI fails, diagnose the failure and suggest a fix.
```

The agent uses `gha_dispatch_workflow` → `gha_list_runs` → `gha_get_run` (polling) →
`github_create_pr`, or `gha_get_run_logs` → analysis.

---

## Troubleshooting

**"GitHub Actions tools are disabled"**
→ Set `MCP_EXPOSE_GITHUB_ACTIONS=true` for the MCP service and restart it.

**"GitHub authentication failed"**
→ Check the token in `GITHUB_TOKEN` of the MCP service. It needs the `repo` and `workflow`
scopes, or for a fine-grained token read and write access to Actions.

**Jenkins tools return 401**
→ Check `JENKINS_URL`, `JENKINS_USERNAME` and `JENKINS_API_TOKEN` of the MCP service.
Ensure the API token was generated from Jenkins, not the user password.

**GitLab tools return 403**
→ Your PAT may not have the `api` scope. Regenerate the token with full `api` access.

**Inbound webhook returns 401**
→ `Invalid … signature` or `token`: the webhook secret in the platform does not match the
environment variable (`SECUREYEOMAN_WEBHOOK_SECRET`, `GITLAB_WEBHOOK_TOKEN`, etc.).

**Inbound webhook returns 503**
→ The environment variable for this provider is not set.

**`ci_wait` times out**
→ Increase `timeoutMs` in the step config (default: 30 minutes). Check the run URL
manually to confirm the CI job started.
