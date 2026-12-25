# Kubernetes Deployment Guide

Deploy SecureYeoman to a Kubernetes cluster using Helm.

## Prerequisites

- Kubernetes cluster (EKS, GKE, AKS, or local kind/k3d)
- [Helm 3](https://helm.sh/docs/intro/install/)
- kubectl configured for your cluster
- Managed PostgreSQL instance (RDS, Cloud SQL, Azure Database) or in-cluster PostgreSQL
- (Optional) cert-manager for TLS
- (Optional) Prometheus Operator for monitoring

## Quick Start

```bash
# Lint the chart
helm lint deploy/helm/secureyeoman

# Install with default values (dev mode)
helm install secureyeoman deploy/helm/secureyeoman \
  --namespace secureyeoman \
  --create-namespace \
  --set secrets.postgresPassword=your-password \
  --set secrets.adminPassword=your-admin-password \
  --set database.host=your-db-host.example.com
```

## Environment-Specific Deployment

### Staging

```bash
helm install secureyeoman deploy/helm/secureyeoman \
  --namespace secureyeoman-staging \
  --create-namespace \
  -f deploy/helm/secureyeoman/values-staging.yaml \
  --set secrets.postgresPassword=your-password \
  --set secrets.adminPassword=your-admin-password \
  --set secrets.signingKey="$(openssl rand -base64 32)" \
  --set secrets.tokenSecret="$(openssl rand -base64 32)" \
  --set secrets.encryptionKey="$(openssl rand -base64 32)" \
  --set database.host=staging-db.example.com \
  --set ingress.hosts[0].host=secureyeoman-staging.example.com
```

### Production

```bash
helm install secureyeoman deploy/helm/secureyeoman \
  --namespace secureyeoman-production \
  --create-namespace \
  -f deploy/helm/secureyeoman/values-production.yaml \
  --set secrets.postgresPassword=your-password \
  --set secrets.adminPassword=your-admin-password \
  --set secrets.signingKey="$(openssl rand -base64 32)" \
  --set secrets.tokenSecret="$(openssl rand -base64 32)" \
  --set secrets.encryptionKey="$(openssl rand -base64 32)" \
  --set database.host=production-db.example.com \
  --set ingress.hosts[0].host=secureyeoman.example.com
```

## Image Pull from GHCR

A single multi-arch image (linux/amd64, linux/arm64) is published to GHCR on tagged releases:

```bash
docker pull ghcr.io/maccracken/secureyeoman:<version>
docker pull ghcr.io/maccracken/secureyeoman:latest
```

The chart runs the core from this image, as its unprivileged user and with a read-only root filesystem. It starts the server directly and skips the image's entrypoint, which would start an embedded PostgreSQL and other services as root.

There is no separate dashboard deployment: the core serves the dashboard at `/`. Images up to 0.5.5 do not contain it, so `/` answers 404 there and only the API is available.

### MCP Server

No MCP image is published. Build one from the repository root, push it to a registry your cluster can read, and enable the deployment:

```bash
docker build -f docker/Dockerfile.mcp -t registry.example.com/secureyeoman-mcp:<version> .
docker push registry.example.com/secureyeoman-mcp:<version>
```

```yaml
mcp:
  enabled: true
image:
  mcp:
    repository: registry.example.com/secureyeoman-mcp
    tag: <version>
secrets:
  mcpCoreApiKey: <output of openssl rand -hex 32>
```

The MCP server signs in to the core with `secrets.mcpCoreApiKey` (at least 32 characters). The chart puts it into the Secret as `MCP_CORE_API_KEY` and gives it to both deployments; the MCP server gets none of the other secrets. With `externalSecrets.enabled` the key `MCP_CORE_API_KEY` has to be in your store instead.

> **Note:** Each release image is signed with Sigstore cosign (keyless). Verify with:
> ```bash
> cosign verify ghcr.io/maccracken/secureyeoman:<version> \
>   --certificate-identity-regexp='^https://github.com/MacCracken/secureyeoman/' \
>   --certificate-oidc-issuer='https://token.actions.githubusercontent.com'
> ```

For private repositories, create an image pull secret:

```bash
kubectl create secret docker-registry ghcr-secret \
  --docker-server=ghcr.io \
  --docker-username=YOUR_GITHUB_USER \
  --docker-password=YOUR_GITHUB_PAT \
  --namespace secureyeoman

# Then set in values:
# imagePullSecrets:
#   - name: ghcr-secret
```

## Configuration

### Values Overview

| Value | Description | Default |
|-------|-------------|---------|
| `core.replicaCount` | Core gateway replicas | 1 |
| `image.core.tag` | Image tag | the chart's `appVersion` |
| `mcp.enabled` | Enable MCP server (needs `image.mcp.repository`) | false |
| `secrets.adminPassword` | Initial admin password | none, required |
| `secrets.mcpCoreApiKey` | Key the MCP server signs in to the core with | none, required with `mcp.enabled` |
| `migration.hookEnabled` | Run database migrations before install and upgrade | true |
| `ingress.enabled` | Enable ingress | false |
| `autoscaling.enabled` | Enable HPA | false |
| `networkPolicy.enabled` | Enable network policies | false |
| `monitoring.enabled` | Enable Prometheus CRDs | false |
| `externalSecrets.enabled` | Use External Secrets Operator | false |

### Database

SecureYeoman expects a PostgreSQL database with pgvector extension:

```yaml
database:
  host: your-rds-endpoint.amazonaws.com
  port: 5432
  name: secureyeoman
  user: secureyeoman

secrets:
  postgresPassword: your-secure-password
```

### Application Secrets

Only `secrets.adminPassword` is required. With a single replica the server generates the signing key, token secret and encryption key when they are empty, and keeps them in the database, encrypted with the admin password: they become unreadable if you change that password later. Set `secrets.signingKey`, `secrets.tokenSecret` and `secrets.encryptionKey` yourself when you run more than one replica, as in the staging and production examples above. Otherwise replicas that start at the same moment can generate different ones, and a login on one is then not valid on the others.

### OAuth Secrets

```bash
helm install secureyeoman deploy/helm/secureyeoman \
  --set secrets.githubOauthClientId=xxx \
  --set secrets.githubOauthClientSecret=xxx \
  --set secrets.googleOauthClientId=xxx \
  --set secrets.googleOauthClientSecret=xxx
```

### External Secrets (Production)

For production, use the External Secrets Operator (0.16 or later) instead of inline secrets:

```yaml
externalSecrets:
  enabled: true
  provider: aws  # aws | gcp | azure
  aws:
    region: us-east-1
    secretName: secureyeoman/production
```

The chart does not create the store. Create a `ClusterSecretStore` named `<release fullname>-secret-store` first, which is `secureyeoman-secret-store` for a release called `secureyeoman`.

`externalSecrets.keys` lists the keys to copy. On AWS and GCP they are properties of the one JSON secret named by `secretName`; in Azure Key Vault each is a secret of its own, with `-` in place of `_` (`POSTGRES-PASSWORD`). Every listed key has to exist, or the operator creates no Secret at all: remove the ones you do not use, and add provider or OAuth keys that you do. `MCP_CORE_API_KEY` is added by itself when `mcp.enabled` is true.

### Ingress

All paths go to the core. The chart always sends `/metrics`, its older name `/prom/metrics` and `/api/v1/internal` to a Service without pods, so the ingress controller answers them with an error. The core serves metrics without a login to any private address, and behind an ingress every client has one; the internal API is only for the MCP server. If you put another proxy in front of the core, block these paths there as well.

### Network Policies

With `networkPolicy.enabled` the core accepts connections only from the MCP server, the ingress controller, the pod of `helm test` and, when monitoring is enabled, Prometheus. Set the namespaces if yours have other names, and the addresses of your database:

```yaml
networkPolicy:
  enabled: true
  ingressNamespace: ingress-nginx
  monitoringNamespace: monitoring
  databaseCIDRs: ["10.0.12.0/24"]  # empty: any address, on database.port only
```

The core may also open connections to port 443 of any address. An AI provider on another port, such as Ollama on 11434, needs a policy of its own.

## Cloud-Specific Notes

### AWS EKS

```yaml
ingress:
  className: alb
  annotations:
    alb.ingress.kubernetes.io/scheme: internet-facing
    alb.ingress.kubernetes.io/target-type: ip
    alb.ingress.kubernetes.io/certificate-arn: arn:aws:acm:...
```

### GCP GKE

```yaml
ingress:
  className: gce
  annotations:
    kubernetes.io/ingress.global-static-ip-name: secureyeoman-ip
    networking.gke.io/managed-certificates: secureyeoman-cert
```

### Azure AKS

```yaml
ingress:
  className: nginx
  annotations:
    cert-manager.io/cluster-issuer: letsencrypt-prod
```

## Monitoring Setup

When using the Prometheus Operator (e.g., kube-prometheus-stack):

```yaml
monitoring:
  enabled: true
  alerts:
    enabled: true
  grafana:
    enabled: true
```

This creates:
- **ServiceMonitor**: Auto-configures Prometheus to scrape `/metrics` on port 18789
- **PrometheusRule**: 9 alert rules (high error rate, latency, memory, audit chain, etc.)
- **Grafana Dashboard ConfigMap**: Auto-discovered by Grafana sidecar

The alert rules and the dashboard use the `secureyeoman_` metric names of `sy-core`. The published image still calls its metrics `friday_`: with it only the "server down" alert can fire, and the dashboard stays empty.

## Upgrading

```bash
helm upgrade secureyeoman deploy/helm/secureyeoman \
  --namespace secureyeoman \
  -f deploy/helm/secureyeoman/values-production.yaml \
  --reset-then-reuse-values \
  --set image.core.tag=<version>
```

## Helm Tests

```bash
helm test secureyeoman --namespace secureyeoman
```

This runs a test pod that curls the core `/health` endpoint.

## Troubleshooting

```bash
# Check pod status
kubectl get pods -n secureyeoman -l app.kubernetes.io/part-of=secureyeoman

# View core logs
kubectl logs -n secureyeoman -l app.kubernetes.io/component=core

# Describe a failing pod
kubectl describe pod -n secureyeoman <pod-name>

# Port-forward to core for local debugging
kubectl port-forward -n secureyeoman svc/secureyeoman-core 18789:18789
```

## Related Documentation

- [Architecture Overview](../../development/architecture.md)
- [Security Model](../security/security-model.md)
- [ADR 012 — Operations & Lifecycle](../../adr/012-operations-and-lifecycle.md)
