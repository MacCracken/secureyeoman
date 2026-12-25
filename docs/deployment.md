# Deployment Guide

## Requirements

- 512MB+ RAM
- 1GB+ disk space
- PostgreSQL 16+ with the pgvector extension

---

## Single Binary (Recommended)

The fastest deployment path. No Node.js, npm, or build toolchain required on the target machine.

### Install

```bash
# Automatic (detects OS/arch, downloads latest release)
curl -fsSL https://secureyeoman.ai/install | bash

# Or download from GitHub Releases and verify
VERSION=<release tag>
URL="https://github.com/MacCracken/secureyeoman/releases/download/$VERSION"
curl -fLO "$URL/secureyeoman-$VERSION-linux-x64" -fLO "$URL/secureyeoman-$VERSION-migrations.tar.gz" -fLO "$URL/secureyeoman-$VERSION-dashboard.tar.gz" -fLO "$URL/SHA256SUMS"
sha256sum -c --ignore-missing SHA256SUMS
sudo install -m 755 "secureyeoman-$VERSION-linux-x64" /usr/local/bin/secureyeoman
sudo tar -xzof "secureyeoman-$VERSION-migrations.tar.gz" -C /usr/local/bin
sudo tar -xzof "secureyeoman-$VERSION-dashboard.tar.gz" -C /usr/local/bin
```

The server reads its SQL migrations from `migrations/` in the directory of the binary and does not start without them. The dashboard is in `secureyeoman-dashboard/` next to it; without that directory only the API is served. Releases up to 0.5.5 have neither archive: the installer fetches the migrations from the tagged source instead, and there is no dashboard.

The checksums only show that the download is intact. To check who built it, see [Release Verification](guides/enterprise/supply-chain-security.md#release-verification).

### Configure

```bash
export SECUREYEOMAN_TOKEN_SECRET="$(openssl rand -base64 32)"
export SECUREYEOMAN_ADMIN_PASSWORD="your-strong-password-here"
export SECUREYEOMAN_SIGNING_KEY="$(openssl rand -base64 32)"
export SECUREYEOMAN_ENCRYPTION_KEY="$(openssl rand -base64 32)"

# AI provider (at least one)
export ANTHROPIC_API_KEY="sk-ant-..."

# PostgreSQL.
# DATABASE_URL works as well, but releases up to 0.5.5 ignore it, DATABASE_PORT and PGSSLMODE.
export DATABASE_HOST=localhost
export DATABASE_USER=secureyeoman
export DATABASE_NAME=secureyeoman
export POSTGRES_PASSWORD="your-db-password"
```

### Run

```bash
secureyeoman start
```

The MCP server is a separate, optional process that the release binary does not contain. Run it from a [source build](#from-source) (`node packages/mcp/dist/cli.js`) or as a container built from `docker/Dockerfile.mcp`, and give it and the server the same [`MCP_CORE_API_KEY`](#production-image).

### systemd Service

```ini
# /etc/systemd/system/secureyeoman.service
[Unit]
Description=SecureYeoman Agent
After=network.target postgresql.service

[Service]
Type=simple
User=secureyeoman
Group=secureyeoman
ExecStart=/usr/local/bin/secureyeoman start
Restart=on-failure
RestartSec=5
EnvironmentFile=/etc/secureyeoman/env

# Security hardening
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths=/home/secureyeoman/.secureyeoman
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
```

```ini
# /etc/systemd/system/secureyeoman-mcp.service (optional, needs a source build in /opt/secureyeoman)
[Unit]
Description=SecureYeoman MCP Service
After=secureyeoman.service
Requires=secureyeoman.service

[Service]
Type=simple
User=secureyeoman
Group=secureyeoman
ExecStart=/usr/bin/node /opt/secureyeoman/packages/mcp/dist/cli.js
Restart=on-failure
RestartSec=5
EnvironmentFile=/etc/secureyeoman/env

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable secureyeoman
sudo systemctl start secureyeoman
```

---

## From Source

### Install

```bash
git clone https://github.com/MacCracken/secureyeoman.git
cd secureyeoman
npm ci
npm run build
```

### Configure

```bash
export SECUREYEOMAN_TOKEN_SECRET="$(openssl rand -base64 32)"
export SECUREYEOMAN_ADMIN_PASSWORD="your-strong-password-here"
export SECUREYEOMAN_SIGNING_KEY="$(openssl rand -base64 32)"
export SECUREYEOMAN_ENCRYPTION_KEY="$(openssl rand -base64 32)"
export ANTHROPIC_API_KEY="sk-ant-..."
```

### Run

```bash
# Direct
node packages/core/dist/cli.js start

# With systemd (update ExecStart to: node /opt/secureyeoman/packages/core/dist/cli.js start)
sudo systemctl start secureyeoman
```

## PostgreSQL: Embedded vs External

The Docker image ships with an **embedded PostgreSQL 17** instance that starts automatically for single-node deployments. No separate database container or external PostgreSQL is required.

| Mode | When | How |
|------|------|-----|
| **Embedded** (default) | `DATABASE_URL` is unset, and `DATABASE_HOST` is unset, `localhost`, or `127.0.0.1` | PostgreSQL runs inside the container via supervisord. Data stored at `/var/lib/postgresql/data`. |
| **External** | `DATABASE_URL` is set, or `DATABASE_HOST` is any other hostname/IP | Embedded PG is skipped. The container connects to your external PostgreSQL. |

**Embedded mode** — zero-config, ideal for development and single-node production:

```bash
docker run -d --name secureyeoman \
  -p 18789:18789 \
  -v pgdata:/var/lib/postgresql/data \
  -v sydata:/home/secureyeoman/.secureyeoman \
  -e SECUREYEOMAN_ADMIN_PASSWORD="your-password" \
  secureyeoman:latest
```

Keep both volumes. When you do not supply `SECUREYEOMAN_JWT_SECRET` and `POSTGRES_PASSWORD`, the container generates them on first boot and stores them in the second volume, as `jwt_secret` and `postgres_password` (mode 0600, never printed). The database password is applied on every start, so you can change it later.

`DATABASE_URL` wins over the separate variables below. Images up to 0.5.5 ignored it: they started the embedded database and wrote your data there. If you ran it that way, dump that database (`docker exec -u postgres secureyeoman pg_dump secureyeoman`) before you replace the container.

**External mode** — for HA, replicated, or managed PostgreSQL (RDS, Cloud SQL, etc.):

```bash
docker run -d --name secureyeoman \
  -p 18789:18789 \
  -v sydata:/home/secureyeoman/.secureyeoman \
  -e SECUREYEOMAN_ADMIN_PASSWORD="your-password" \
  -e DATABASE_HOST=db.example.com \
  -e DATABASE_USER=secureyeoman \
  -e DATABASE_NAME=secureyeoman \
  -e POSTGRES_PASSWORD=your-db-password \
  secureyeoman:latest
```

For a database that requires TLS add `PGSSLMODE=require` (or `?sslmode=require` to `DATABASE_URL`). The TypeScript gateway in the published image then checks the server's certificate; when it comes from a private CA, as with DigitalOcean, put the CA's PEM text into `DATABASE_CA`.

The volume is needed here too: without it every new container generates another `jwt_secret`, which ends all sessions and makes the existing audit chain fail its check.

With `docker compose`, the `sy-pg` service is gated behind the `external-db` profile. To use it instead of embedded PG:

```bash
DATABASE_HOST=sy-pg docker compose --env-file .env.dev --profile dev --profile external-db up -d
```

---

## Docker

Pre-built multi-arch images (linux/amd64, linux/arm64) are published to GHCR on every tagged release:

```bash
docker pull ghcr.io/maccracken/secureyeoman:latest
docker pull ghcr.io/maccracken/secureyeoman:0.5.0  # pinned version
```

The image serves the API and the dashboard. Images up to 0.5.5 do not contain the dashboard, so `/` answers 404 there, and they listen on loopback inside the container unless you add `-e SECUREYEOMAN_HOST=0.0.0.0`.

These Dockerfiles are provided. All but the release one build from source and need only a git checkout:

| File | Contents |
|------|----------|
| `Dockerfile` | Production image: `sy-core` (Rust) and the dashboard, on the AGNOS base |
| `Dockerfile.dev` | The same for local development (compose profile `dev`) |
| `docker/Dockerfile.mcp` | MCP service (`packages/mcp` on Node.js) |
| `Dockerfile.agent` | Agent runtime (Tier 2.5) |
| `Dockerfile.security-toolkit` | MCP service on Kali with the security tools |
| `docker/Dockerfile.release` | CI release (multi-arch): the TypeScript gateway, from binaries built in CI |

### Docker Compose

Every service belongs to a profile, so `docker compose up` without `--profile` starts nothing. The services read `.env.dev`, which has to exist:

```bash
cp .env.dev.example .env.dev   # set SECUREYEOMAN_ADMIN_PASSWORD

# Development: core, MCP service, dashboard with hot reload
docker compose --env-file .env.dev --profile dev up -d

# Production: core, MCP service, OPA policy sidecar
docker compose --env-file .env.dev --profile prod up -d --build
```

Services:

| Service | Port | Profile | Description |
|---------|------|---------|-------------|
| `sy-core` | 18789 | `dev`, `full-dev` | Agent engine + REST API + dashboard, with embedded PostgreSQL |
| `secureyeoman` | 18789 | `prod` | The same from the production `Dockerfile` |
| `sy-mcp` | 3001 | `dev`, `prod`, `mcp`, `full`, `full-dev` | MCP protocol server; needs a running core |
| `sy-dashboard-dev` | 3000 | `dev`, `full-dev` | Vite dev server for frontend development |
| `sy-pg` | 127.0.0.1:5432 | `external-db` | PostgreSQL with pgvector, instead of the embedded one |
| `sy-opa` | none | `opa`, `prod`, `full`, `full-dev` | Open Policy Agent on a network of its own, reachable only from the core |
| `sy-agent`, `sy-agent-pg` | 8099 | `agent`, `full`, `full-dev` | Agent runtime and its database |

### Production image

```bash
docker build -t secureyeoman:latest .

docker run -d \
  --name secureyeoman \
  -p 18789:18789 \
  -v secureyeoman-data:/home/secureyeoman/.secureyeoman \
  -e SECUREYEOMAN_ADMIN_PASSWORD="your-password" \
  -e DATABASE_URL="postgresql://..." \
  secureyeoman:latest
```

`SECUREYEOMAN_JWT_SECRET` signs login tokens. Without it the container generates one and keeps it in the data volume, as described above. Outside the container `sy-core` refuses to listen on anything but loopback without one of at least 32 bytes. To rotate it, put the old value in `SECUREYEOMAN_JWT_SECRET_PREVIOUS` until its tokens have expired. Set `SECUREYEOMAN_SIGNING_KEY` before the first rotation: when it is unset, the key of the audit chain is derived from the JWT secret.

The MCP service signs in to `sy-core` with `MCP_CORE_API_KEY`, which both have to know. Compose generates one on first boot and shares it through the volume `mcp-key`. Elsewhere set the same value of at least 32 characters (`openssl rand -hex 32`) for the core and the MCP service, which does not start without one. The TypeScript gateway takes the key too, but not in releases up to 0.5.5: those made up a key of their own.

### HTTPS in the container

With `TLS_ENABLED=true` the image runs Caddy in front of the core on `TLS_PORT` (443). Give it `TLS_CERT_PATH` and `TLS_KEY_PATH`, two files that the user `secureyeoman` in the container can read (`docker run --rm --entrypoint id <image> secureyeoman` prints its uid), or only `TLS_DOMAIN` for a certificate from Let's Encrypt. The latter needs a public domain that resolves to the host and port 443 reachable from the internet, so it does not work with another `TLS_PORT`. Certificates are kept in `/data/caddy`; mount a volume there (compose does). See the [TLS guide](guides/security/tls-certificates.md).

## Reverse Proxy

### Client addresses behind a proxy

Behind a reverse proxy every connection reaches sy-core from the proxy's address. The local-network gate, rate limits and IP-reputation blocks are per client, so tell sy-core which peers are your proxies:

```bash
# Addresses or CIDR ranges of the proxies in front of sy-core
SECUREYEOMAN_TRUSTED_PROXIES=127.0.0.1,::1
```

`X-Forwarded-For` is honored only on connections from one of these peers, and it is read from the right, skipping trusted hops, so a client cannot prepend an address of its own; nginx's `$proxy_add_x_forwarded_for` (which appends) is safe. Without the setting the header is ignored and every proxied client shares the proxy's address. The bundled Docker image sets `127.0.0.1,::1` when it runs Caddy for TLS. `SECUREYEOMAN_TRUST_PROXY_HEADERS=true` with no list trusts proxies on loopback and private networks. Loopback is never auto-blocked by IP reputation.

### Security Headers

The gateway automatically sets standard HTTP security headers on every response (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`, and HSTS when TLS is active). You do **not** need to duplicate these in your reverse proxy configuration. If your proxy adds the same headers, the gateway's values will take precedence (or you may get duplicate headers depending on your proxy config).

### nginx

```nginx
server {
    listen 443 ssl http2;
    server_name secureyeoman.example.com;

    ssl_certificate /etc/letsencrypt/live/secureyeoman.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/secureyeoman.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:18789;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        # Chat answers are streamed, and a model can be silent for minutes
        proxy_buffering off;
        proxy_read_timeout 600s;
        client_max_body_size 10m;
    }

    # WebSocket support (/ws/ on sy-core, /api/v1/ws on the TypeScript gateway)
    location ~ ^/(ws/|api/v1/ws) {
        proxy_pass http://127.0.0.1:18789;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 86400;
    }

    # GitHub webhooks (no auth required)
    location /api/v1/webhooks/ {
        proxy_pass http://127.0.0.1:18789;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
    }

    # MCP service (if running)
    location /mcp/ {
        proxy_pass http://127.0.0.1:3001;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        # SSE support
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 86400;
    }

    # The home page of the dashboard has the same address as the core's metrics, which need
    # no login. Always answer with the page.
    location = /metrics {
        proxy_pass http://127.0.0.1:18789/;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }

    # For private addresses only, and behind this proxy every client can seem to have one
    location = /prom/metrics { return 403; }
    location /api/v1/internal/ { return 403; }
}
```

Let Prometheus scrape the core directly, not through the proxy.

### Caddy

```
secureyeoman.example.com {
    # For the same reasons as in the nginx example
    rewrite /metrics /
    @internal path /prom/metrics /api/v1/internal/*
    respond @internal 403
    reverse_proxy localhost:18789
}
```

## Monitoring Stack

Deploy the full observability stack:

```bash
docker compose --env-file .env.dev -f deploy/logging/docker-compose-loki.yml up -d
```

This starts, on loopback only:
- **Loki** (port 3100) — Log aggregation
- **Alloy** — Log collection: the containers of the `secureyeoman` compose project, and `/var/log/secureyeoman` for host installs. It reads the Docker socket, which is root access to the host
- **Grafana** (port 3002) — Dashboards; log in as `admin` with `GF_ADMIN_PASSWORD` (default `admin`)
- **Prometheus** (port 9090) — Metrics, scraped from `/metrics` of the core on port 18789 of the host. The endpoint answers private addresses only

In Grafana, add the data sources `http://loki:3100` and `http://prometheus:9090`, then import the dashboard from `deploy/grafana/secureyeoman-dashboard.json`.

## Kubernetes

For Kubernetes deployments using Helm, see the dedicated [Kubernetes Deployment Guide](guides/deployment/kubernetes-deployment.md).

The Helm chart supports:
- **Cloud-agnostic**: EKS, GKE, AKS via values overrides
- **Autoscaling**: HPA for core and MCP services
- **Observability**: Prometheus ServiceMonitor, PrometheusRule (9 alerts), Grafana dashboard
- **Security**: Non-root containers, NetworkPolicies, ExternalSecret CRD support
- **Environments**: Dev, staging, and production values files

```bash
# Quick start
helm install secureyeoman deploy/helm/secureyeoman \
  --namespace secureyeoman --create-namespace \
  --set secrets.postgresPassword=your-password \
  --set secrets.adminPassword=your-admin-password \
  --set database.host=your-db.example.com
```

## Backup

### PostgreSQL Backup

The gateway takes and restores backups over the REST API; `sy-core` answers `501`. See the [Backup & Disaster Recovery Guide](guides/enterprise/backup-disaster-recovery.md) for full details.

```bash
# Via API
curl -X POST http://localhost:18789/api/v1/admin/backups \
  -H "Authorization: Bearer $TOKEN"

# Manual pg_dump
pg_dump -Fc secureyeoman > /backup/secureyeoman-$(date +%Y%m%d).dump
```

### Automated Backup Script

```bash
#!/bin/bash
BACKUP_DIR="/backup/secureyeoman/$(date +%Y%m%d)"
mkdir -p "$BACKUP_DIR"
pg_dump -Fc secureyeoman > "$BACKUP_DIR/secureyeoman.dump"
# Retain 30 days
find /backup/secureyeoman -type d -mtime +30 -exec rm -rf {} +
```
