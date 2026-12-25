# High Availability Guide

SecureYeoman keeps its state in PostgreSQL. High availability therefore comes from the database and from running more than one copy of the server. SecureYeoman has no failover, replication or multi-region features of its own.

## What Is Not Available

These settings are accepted in the configuration but do nothing on either server:

| Setting | Meant for |
|---------|-----------|
| `core.database.readReplicas`, `replicaPoolSize`, `maxReplicationLagMs` | Sending read queries to PostgreSQL replicas. All queries go to the primary |
| `a2a.federation` (`clusterId`, `region`, `remoteClusters`, `allowContentReplication`) | Delegating to agents in other clusters |
| `backupReplication` | Copying backups to S3, Azure, GCS or a directory |

To share skills and personalities between instances, see [Federation](federation.md). To copy backups to another place, see [Off-Instance Sync](backup-disaster-recovery.md#off-instance-sync).

## Database Failover

Use the failover of your database: a managed PostgreSQL with a standby, or a tool such as [Patroni](https://patroni.readthedocs.io/) or [pg_auto_failover](https://pg-auto-failover.readthedocs.io/). The database needs the `pgvector` extension.

Point `DATABASE_HOST` to an address that follows the primary, for example a virtual IP, a service name or a connection pooler. The server connects again after a failover; until then its requests to the database fail.

## Several Copies of the Server

With the Helm chart:

```yaml
core:
  replicaCount: 3

secrets:
  signingKey: "<random>"
  tokenSecret: "<random>"
  encryptionKey: "<random>"
  adminPassword: "<password>"

database:
  host: postgres.example.com

podDisruptionBudget:
  enabled: true
  core:
    minAvailable: 1
```

- Set the four secrets yourself. Every copy must have the same ones.
- `autoscaling.enabled: true` adds a horizontal pod autoscaler (2 to 10 copies of the core by default) and replaces `replicaCount`.
- The chart runs database migrations in a job before the new copies start (`migration.hookEnabled`). `sy-core` has no migration command: set it to `false` for images built from `Dockerfile`.
- Each copy counts requests for the [rate limits](../security/rate-limiting.md) on its own. Only the TypeScript gateway can share the counters, through Redis.

See the [Kubernetes guide](../deployment/kubernetes-deployment.md) for the chart itself.

## Health Checks

| Path | Answers | Server |
|------|---------|--------|
| `/health/live` | 200 while the process runs | Both |
| `/health/ready` | 200, or 503 while the database is not reachable | Both |
| `/health` | On `sy-core`, 200 while the process runs, with the state in the body. On the gateway, the same as `/health/ready` | Both |
| `/health/deep` | 200, or 207 if a component has a problem | TypeScript gateway |

On the gateway, `/health/ready` also answers 503 while the application or the audit chain is not ready.

### Example of `/health/deep`

```json
{
  "status": "ok",
  "version": "0.5.5",
  "uptime": 86400000,
  "components": {
    "database": { "ok": true, "detail": "3ms" },
    "auditChain": { "ok": true, "detail": "initialized" },
    "auth": { "ok": true, "detail": "active" },
    "websocket": { "ok": true, "detail": "12 client(s) connected" },
    "intent": { "ok": true, "detail": "active" },
    "replicationLag": { "ok": true, "detail": "No read replicas configured" },
    "vectorStore": { "ok": true, "detail": "pgvector operational" },
    "certExpiry": { "ok": true, "detail": "Certificate valid for 89 day(s)" },
    "readReplicas": { "ok": true, "detail": "No read replicas configured" },
    "integrations": { "ok": true, "detail": "5 active adapter(s)" }
  },
  "memory": { "rss": 312000000, "heapUsed": 180000000 }
}
```

A certificate that expires within 7 days is reported as a problem.

### Kubernetes Probes

The Helm chart uses `/health` for all probes. In your own manifests, use `/health/ready` for readiness, so that a copy without a database gets no traffic:

```yaml
readinessProbe:
  httpGet:
    path: /health/ready
    port: 18789
  initialDelaySeconds: 10
  periodSeconds: 15

livenessProbe:
  httpGet:
    path: /health/live
    port: 18789
  initialDelaySeconds: 5
  periodSeconds: 10
```
