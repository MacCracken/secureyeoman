# Observability & Telemetry Guide

This guide covers Prometheus metrics, OpenTelemetry tracing, alert rules, log formats, and Grafana dashboards.

| | TypeScript gateway | `sy-core` |
|---|---|---|
| Prometheus metrics | Names start with `friday_` | Names start with `secureyeoman_` |
| OpenTelemetry traces | HTTP requests, AI calls, MCP tool calls, workflow steps, memory | No |
| Alert rules | Yes, with limits | Not evaluated; creating, enabling and testing answer 501 |
| Log format | JSON, ECS or readable text | Plain text |
| `X-Correlation-ID` | Yes | Yes |

## Prometheus Metrics

Both servers have a Prometheus scrape endpoint at `/metrics`:

```
GET http://<host>:18789/metrics
Content-Type: text/plain; version=0.0.4; charset=utf-8
```

A legacy alias also exists at `/prom/metrics`. The endpoints need no login, so they answer only clients with a private address that connect directly. Requests from other addresses or through a reverse proxy get 403. On `sy-core`, a proxy listed in `SECUREYEOMAN_TRUSTED_PROXIES` may pass on requests from private addresses.

### Scrape Config

```yaml
scrape_configs:
  - job_name: secureyeoman
    static_configs:
      - targets: ['secureyeoman:18789']
    metrics_path: /metrics
    scrape_interval: 15s
```

### Available Metrics

The TypeScript gateway prefixes its metrics with `friday_`. See [`docs/ops/grafana/README.md`](../../ops/grafana/README.md) for the table.

`sy-core` has these:

| Metric | Type | Description |
|--------|------|-------------|
| `secureyeoman_api_calls_total` | counter | API requests answered |
| `secureyeoman_api_errors_total` | counter | API requests answered with a server error (5xx) |
| `secureyeoman_api_latency_avg_ms` | gauge | Mean time to answer an API request since the server started |
| `secureyeoman_auth_failures_total` | counter | API requests refused for bad or missing credentials |
| `secureyeoman_rate_limit_hits_total` | counter | API requests refused as too many |
| `secureyeoman_memory_used_mb` | gauge | Resident memory of the server process |
| `secureyeoman_tasks_queue_depth` | gauge | Tasks waiting to run |
| `secureyeoman_audit_chain_valid` | gauge | 1 if the audit chain passed its last verification |
| `secureyeoman_database_up` | gauge | 1 if the database answers |

`deploy/prometheus/` has a ready configuration with alert rules for Prometheus. It renames `friday_` to `secureyeoman_`, so the rules work with both servers.

---

## OpenTelemetry Tracing (TypeScript Gateway)

### Enable

Set the `OTEL_EXPORTER_OTLP_ENDPOINT` environment variable before starting SecureYeoman:

```bash
export OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4317
export OTEL_SERVICE_NAME=secureyeoman        # optional, defaults to "secureyeoman"
```

The gateway then sends spans over OTLP gRPC for:

- HTTP requests (`<method> <route>`), without the query of the URL
- calls to AI providers (`ai.chat <provider>/<model>`)
- MCP tool calls (`mcp.tool <name>`)
- workflow steps
- saving and recalling memories

Every response carries the ID of its trace in the header `X-Trace-Id`. The span of a request is not connected with those of the AI calls and tools it leads to; use the [correlation ID](#correlation-ids) to follow a request in the logs.

### Docker Compose Example

```yaml
services:
  secureyeoman:
    image: ghcr.io/maccracken/secureyeoman:<version>
    environment:
      OTEL_EXPORTER_OTLP_ENDPOINT: http://otel-collector:4317

  otel-collector:
    image: otel/opentelemetry-collector-contrib:latest
    volumes:
      - ./otel-config.yaml:/etc/otel-collector-config.yaml
    command: ["--config=/etc/otel-collector-config.yaml"]

  jaeger:
    image: jaegertracing/all-in-one:latest
    ports:
      - "16686:16686"
```

---

## Alert Rules (TypeScript Gateway)

Alert rules compare the gateway's metrics with a threshold and notify you in the app and through external channels.

The gateway checks the rules every 5 seconds, whether or not a dashboard is open. If several gateways share one database, a rule fires once in its cooldown. A gateway that is down checks nothing: to notice that too, use Prometheus with the rules in `deploy/prometheus/alert-rules.yml`.

`sy-core` stores rules of an earlier gateway: they can be read, changed, disabled and deleted.

### Dashboard

**Developers → Alert Rules** lists the rules. You can change, disable and delete them there. New rules are created through the API.

### API

```
GET    /api/v1/alerts/rules
POST   /api/v1/alerts/rules
GET    /api/v1/alerts/rules/:id
PATCH  /api/v1/alerts/rules/:id
DELETE /api/v1/alerts/rules/:id
POST   /api/v1/alerts/rules/:id/test
```

### Create a Rule

```bash
curl -X POST http://localhost:18789/api/v1/alerts/rules \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "High rate limit hits",
    "metricPath": "security.rateLimitHitsTotal",
    "operator": "gt",
    "threshold": 500,
    "cooldownSeconds": 300,
    "enabled": true,
    "channels": [
      { "type": "slack", "url": "https://hooks.slack.com/services/..." }
    ]
  }'
```

### Metric Paths

Use dot-notation into the `MetricsSnapshot` shape:

| Path | Description |
|------|-------------|
| `security.rateLimitHitsTotal` | Rate-limit rejections |
| `security.authFailuresTotal` | Auth failures |
| `security.blockedRequestsTotal` | Blocked requests |
| `tasks.queueDepth` | Task queue depth |
| `tasks.inProgress` | Tasks in progress |
| `resources.cpuPercent` | CPU % |
| `resources.memoryUsedMb` | Memory used (MB) |
| `resources.apiErrorsTotal` | AI API errors |
| `resources.costUsdToday` | Cost today (USD) |

### Operators

`gt` (>), `lt` (<), `gte` (≥), `lte` (≤), `eq` (=)

A rule that has fired stays silent for `cooldownSeconds` (default 300).

### Channel Configuration

#### Slack

```json
{ "type": "slack", "url": "https://hooks.slack.com/services/T.../B.../..." }
```

#### PagerDuty

```json
{ "type": "pagerduty", "routingKey": "<integration-key>" }
```

#### OpsGenie

```json
{ "type": "opsgenie", "routingKey": "<genie-key>" }
```

#### Webhook

```json
{ "type": "webhook", "url": "https://your-service.example.com/webhook" }
```

The webhook receives:

```json
{
  "rule": { "id": "...", "name": "...", "metricPath": "...", "operator": "gt", "threshold": 500 },
  "value": 523,
  "snapshot_timestamp": 1700000000000
}
```

#### ntfy

```json
{ "type": "ntfy", "url": "https://ntfy.sh/<topic>", "routingKey": "<optional access token>" }
```

### Test-Fire

Send the metrics to test the rule with. Without them the answer is always `{ "fired": false, "value": null }`. If the rule fires, its channels are notified.

```bash
curl -X POST http://localhost:18789/api/v1/alerts/rules/<id>/test \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "security": { "rateLimitHitsTotal": 523 } }'
```

Returns `{ "fired": true, "value": 523 }` or, below the threshold, `{ "fired": false, "value": 12 }`.

---

## Log Formats

The released binaries and the published image write JSON lines. When you run the gateway from source, it writes readable lines unless you set `SECUREYEOMAN_LOG_FORMAT=json`. For Loki or Elasticsearch ingestion with the field names of the Elastic Common Schema, set `LOG_FORMAT=ecs` as well:

```bash
export SECUREYEOMAN_LOG_FORMAT=json
export LOG_FORMAT=ecs
```

```json
{
  "@timestamp": "2026-02-28T12:00:00.000Z",
  "log.level": "info",
  "service.name": "secureyeoman",
  "transaction.id": "01936f3c-8a1e-7c3b-9d2f-5e6a7b8c9d0e",
  "msg": "Chat request processed"
}
```

`transaction.id` is the correlation ID of the request. Lines that are written within a span also have `trace.id` and `span.id`.

`sy-core` writes plain text. Its log level is set with `RUST_LOG`, for example `RUST_LOG=sy_core=debug`.

### Loki Label Configuration

In Grafana Alloy (the logging stack in `deploy/logging/` uses it; see `config.alloy` there):

```alloy
loki.process "secureyeoman" {
  forward_to = [loki.write.default.receiver]

  stage.json {
    // Quoted, because the field names contain dots
    expressions = {
      level   = "\"log.level\"",
      service = "\"service.name\"",
    }
  }

  stage.labels {
    values = { level = null, service = null }
  }
}
```

### Search by Correlation ID in Loki

```logql
{service="secureyeoman"} | json | transaction_id = "01936f3c-8a1e-7c3b-9d2f-5e6a7b8c9d0e"
```

---

## Correlation IDs

Both servers give every request a correlation ID and return it in the `X-Correlation-ID` header. If the request already has that header, its value is kept.

On the TypeScript gateway the ID is also in the ECS log lines and in the audit events of the request, and the request logs carry the `userId` and `role` of the signed-in user.

---

## Grafana Dashboards

Two pre-built dashboards are in `docs/ops/grafana/`. They use the `friday_` names of the TypeScript gateway:

| Dashboard | File |
|-----------|------|
| Overview | `secureyeoman-overview.json` |
| Alerts & Incidents | `secureyeoman-alerts.json` |

`deploy/grafana/secureyeoman-dashboard.json` uses the `secureyeoman_` names, for `sy-core` or for metrics renamed as in `deploy/prometheus/prometheus.yml`. With `sy-core`, the panels for tasks, cost, tokens, CPU and audit entries stay empty.

Import via **Dashboards → New → Import**. See [`docs/ops/grafana/README.md`](../../ops/grafana/README.md) for full instructions.
