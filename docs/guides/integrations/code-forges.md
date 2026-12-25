# Code Forge Adapter Guide

SecureYeoman provides a unified code forge abstraction for repositories, pull requests and
pipelines across five forge platforms through a single set of REST endpoints.

The gateway (released binaries, published container image) and `sy-core` (built by `Dockerfile` and
`docker-compose.yml`) both have the endpoints under `/api/v1/forge/`. Artifact registries,
Artifactory and CI/CD webhooks are only in the gateway. The endpoints for forges, artifacts and
Artifactory need the role `admin`.

---

## Supported Forges

| Forge | `provider` | Auto-configured |
|-------|---------|-----------------|
| Delta | `delta` | Yes (`DELTA_URL`, `DELTA_API_TOKEN`) |
| GitHub | `github` | No |
| GitLab | `gitlab` | No |
| Bitbucket | `bitbucket` | No |
| Gitea | `gitea` | No |

---

## Adding a Forge Connection

Register a connection in the dashboard under **Connections > Integrations > DevOps**, or via REST:

```
POST /api/v1/forge/connections
```

```json
{
  "provider": "github",
  "baseUrl": "https://github.com",
  "token": "ghp_..."
}
```

For GitHub, `baseUrl` is the address of the website, not of the API. The answer contains the `key`
of the connection, made of the provider and the host, for example `github:github.com`. The other
endpoints take this key.

> Connections are kept in memory only. After a restart of the server, you have to add them again.
> Only the Delta connection from `DELTA_URL` comes back by itself.

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/api/v1/forge/connections` | Create a connection |
| `GET` | `/api/v1/forge/connections` | List all connections |
| `DELETE` | `/api/v1/forge/connections/:key` | Remove a connection |
| `GET` | `/api/v1/forge/:key/health` | Check connectivity |

---

## Browsing Repos, PRs, and Pipelines

Once a connection is registered, query its resources through normalized endpoints:

```
GET  /api/v1/forge/:key/repos
GET  /api/v1/forge/:key/repos/:owner/:name
GET  /api/v1/forge/:key/repos/:owner/:name/pulls
GET  /api/v1/forge/:key/repos/:owner/:name/pulls/:number
GET  /api/v1/forge/:key/repos/:owner/:name/branches
GET  /api/v1/forge/:key/repos/:owner/:name/releases
GET  /api/v1/forge/:key/repos/:owner/:name/pipelines
POST /api/v1/forge/:key/repos/:owner/:name/pipelines/trigger
POST /api/v1/forge/:key/repos/:owner/:name/pipelines/:id/cancel
```

All responses use the same normalized shape regardless of the underlying forge.

---

## Artifact Registries

These endpoints of the gateway list container images and build artifacts. They work for the Delta
connection from `DELTA_URL` only: for connections that you add yourself they answer `404`.

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/v1/forge/:key/artifacts/images?owner=...` | List images |
| `GET` | `/api/v1/forge/:key/artifacts/images/:owner/:name/tags` | List tags of an image |
| `GET` | `/api/v1/forge/:key/repos/:owner/:name/pipelines/:pipelineId/artifacts` | List build artifacts |

---

## JFrog Artifactory Integration

The gateway has endpoints for repositories, Docker images, builds, and artifact promotion in JFrog
Artifactory. There is no page for them in the dashboard.

Add a connection first. Like forge connections, it is kept in memory only:

```
POST /api/v1/artifactory/connections
```

```json
{
  "baseUrl": "https://example.jfrog.io/artifactory",
  "token": "..."
}
```

`username` and `password` can be given instead of `token`. The answer contains the `key` for the
other endpoints. They are below `/api/v1/artifactory/`:

| Endpoint | Description |
|----------|-------------|
| `GET /connections` | List connections |
| `DELETE /connections/:key` | Remove a connection |
| `GET /:key/health` | Check connectivity |
| `GET /:key/repos` | List repositories |
| `GET /:key/repos/:repoKey` | Get a repository |
| `GET /:key/repos/:repoKey/browse` | Browse folder structure |
| `GET /:key/repos/:repoKey/info?path=...` | Get details of a file or folder |
| `GET /:key/search?name=...` | Search by name |
| `POST /:key/search/aql` | Artifact Query Language search (`{ "query": "..." }`) |
| `GET /:key/docker/:repoKey/images` | List Docker images |
| `GET /:key/docker/:repoKey/images/:image/tags` | List image tags |
| `GET /:key/builds` | List builds |
| `GET /:key/builds/:name` | Get the latest run of a build |
| `GET /:key/builds/:name/:number` | Get one run of a build |
| `POST /:key/builds/:name/:number/promote` | Promote a build |

---

## Webhook Event Timeline

The gateway keeps the last 1000 inbound CI/CD webhook events in memory. This gives you a
chronological view of all CI activity since the start.

Events come from the endpoint `POST /api/v1/webhooks/ci/:provider`, see
[CI/CD Integration](cicd-integration.md#webhook-setup-inbound-events). Eight providers are
supported: GitHub, Jenkins, GitLab, Northflank, Delta, Travis CI, Bitbucket and Gitea.

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/v1/webhooks/timeline` | List recent webhook events (`?provider=`, `?repo=`, `?event=`, `?limit=`, `?offset=`) |
| `GET` | `/api/v1/webhooks/timeline/:id` | Get event details |
| `DELETE` | `/api/v1/webhooks/timeline` | Clear the list |

Events are normalized into a common shape with provider, event type, timestamp, and
raw payload for drill-down.

---

## Dashboard Usage

The panel for code forges is under **Connections > Integrations > DevOps**. It manages the
connections and shows repositories, pull requests and pipelines.
