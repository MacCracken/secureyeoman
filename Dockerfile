# Dockerfile — Production image: sy-core + dashboard on the AGNOS base
#
# Builds everything from source, so a git checkout is all it needs:
#   docker build -t secureyeoman .
#
# Builder 1: Rust (compiles the sy-core binary)
# Builder 2: Node (compiles the dashboard SPA)
# Runtime: ghcr.io/maccracken/agnosticos (LLM Gateway on 8088, Agent Runtime on 8090)
#
# Dockerfile.dev has the same stages; keep the two in step. The image published to
# GHCR is a different one, docker/Dockerfile.release.

# Build args (must be before FROM to be usable in FROM lines)
ARG NODE_IMAGE=node:26-alpine

# ---- rust builder ----
FROM rust:1.100 AS rust-builder

RUN apt-get update && apt-get install -y --no-install-recommends protobuf-compiler && rm -rf /var/lib/apt/lists/*

WORKDIR /build

# Compile the dependencies against stub sources (cached layer)
COPY crates/Cargo.toml crates/Cargo.lock crates/
COPY crates/sy-core/Cargo.toml crates/sy-core/Cargo.toml
RUN mkdir -p crates/sy-core/src/bin/sy-edge \
 && echo "" > crates/sy-core/src/lib.rs \
 && echo "fn main() {}" > crates/sy-core/src/main.rs \
 && echo "fn main() {}" > crates/sy-core/src/bin/sy-edge/main.rs \
 && cd crates && cargo build --release --locked --bin sy-core

COPY crates/ crates/
# The schema is compiled into sy-core
COPY packages/core/src/storage/migrations/ packages/core/src/storage/migrations/

# COPY keeps the sources' own dates; without the touch cargo takes the newer stub build
# for up to date and the image ships an empty binary.
RUN touch crates/sy-core/src/lib.rs crates/sy-core/src/main.rs \
 && cd crates && cargo build --release --locked --bin sy-core \
 && cp target/release/sy-core /build/sy-core

# ---- dashboard builder ----
FROM ${NODE_IMAGE} AS dashboard-builder

WORKDIR /app

# Copy workspace manifests for layer caching — include core's package.json
# for transitive type deps (@types/node), but we don't build core.
COPY .npmrc package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/core/package.json packages/core/
COPY packages/dashboard/package.json packages/dashboard/

RUN npm install --ignore-scripts --include=optional

COPY tsconfig.json ./
COPY packages/shared/ packages/shared/
COPY packages/dashboard/ packages/dashboard/

RUN npm run build --workspace=@secureyeoman/shared && \
    npm run build --workspace=@secureyeoman/dashboard

# ---- caddy ----
FROM caddy:2.11.9-alpine AS caddy

# ---- runtime ----
FROM ghcr.io/maccracken/agnosticos:2026.3.31

LABEL org.opencontainers.image.source="https://github.com/MacCracken/secureyeoman"
LABEL org.opencontainers.image.description="SecureYeoman — Secure, local-first AI assistant (on AGNOS)"
LABEL org.opencontainers.image.licenses="AGPL-3.0-only"

USER root

RUN apt-get update && apt-get install -y --no-install-recommends \
    git curl wget gettext-base supervisor \
    postgresql-17 postgresql-17-pgvector gosu \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd -g 1001 secureyeoman && useradd -u 1001 -g secureyeoman -G agnos -d /home/secureyeoman -m secureyeoman \
 && mkdir -p /home/secureyeoman/.secureyeoman/data /home/secureyeoman/.secureyeoman/workspace \
 && chown -R secureyeoman:secureyeoman /home/secureyeoman \
 && mkdir -p /usr/share/secureyeoman/community-repo \
 && chown -R secureyeoman:secureyeoman /usr/share/secureyeoman \
 && chown -R secureyeoman:agnos /run/agnos /var/lib/agnos /var/log/agnos /etc/agnos

COPY --from=caddy /usr/bin/caddy /usr/local/bin/caddy

ENV COMMUNITY_REPO_PATH=/usr/share/secureyeoman/community-repo

COPY --from=rust-builder /build/sy-core /usr/local/bin/secureyeoman

# Dashboard SPA (served by sy-core via static file serving)
COPY --from=dashboard-builder /app/packages/dashboard/dist /usr/share/secureyeoman/dashboard/

# Embedded PostgreSQL config
COPY docker/postgresql.conf /etc/postgresql/postgresql.conf
RUN mkdir -p /etc/postgresql /var/lib/postgresql/data /run/postgresql \
 && chown -R postgres:postgres /var/lib/postgresql /run/postgresql /etc/postgresql

# Supervisord + Caddy config
COPY docker/supervisord.conf /etc/supervisord.conf
COPY docker/Caddyfile.template /etc/caddy/Caddyfile.template
RUN mkdir -p /var/log/supervisor /etc/caddy /data/caddy \
 && chown -R secureyeoman:secureyeoman /etc/caddy /data/caddy /var/log/supervisor

# Combined entrypoint: configures TLS + supervisord
COPY docker/entrypoint-combined.sh /usr/local/bin/entrypoint-combined.sh
RUN chmod +x /usr/local/bin/entrypoint-combined.sh

EXPOSE 18789 443 5432 8088 8090

# HTTP liveness probe. sy-core has no `health` subcommand: it starts a server whatever
# its arguments are. /health returns 200 even when degraded, which is the correct
# liveness signal.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -sf http://127.0.0.1:18789/health || exit 1

# Entrypoint runs as root for PG init; supervisord drops to secureyeoman/postgres per program.
ENTRYPOINT ["tini", "--", "/usr/local/bin/entrypoint-combined.sh"]
CMD ["secureyeoman", "start"]
