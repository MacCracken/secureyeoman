#!/bin/sh
# Combined entrypoint: configures TLS (Caddy) and process supervision (supervisord)
# for AGNOS services (LLM Gateway + Agent Runtime) and SecureYeoman.
set -e
# Signal handling: exec supervisord replaces this shell (PID 1),
# so SIGTERM goes directly to supervisord which manages child shutdown.

# PostgreSQL binaries (Debian packages install to /usr/lib/postgresql/<ver>/bin/)
export PATH="/usr/lib/postgresql/17/bin:$PATH"

AGNOS_VERSION="$(cat /etc/agnos/VERSION 2>/dev/null || echo 'unknown')"
echo "AGNOS v${AGNOS_VERSION} + SecureYeoman starting..."

# --- AGNOS defaults ---
export AGNOS_LOG_FORMAT="${AGNOS_LOG_FORMAT:-json}"
export RUST_LOG="${RUST_LOG:-info}"
export AGNOS_RUNTIME_BIND="${AGNOS_RUNTIME_BIND:-127.0.0.1}"
export AGNOS_GATEWAY_BIND="${AGNOS_GATEWAY_BIND:-127.0.0.1}"
export AGNOS_GATEWAY_URL="${AGNOS_GATEWAY_URL:-http://127.0.0.1:8088}"
export AGNOS_RUNTIME_URL="${AGNOS_RUNTIME_URL:-http://127.0.0.1:8090}"

# A container's loopback cannot be reached from outside it.
export SECUREYEOMAN_HOST="${SECUREYEOMAN_HOST:-0.0.0.0}"

# --- Generated secrets ---
# Kept in the data volume, so sessions and the database login survive a
# replaced container.
SECRETS_DIR=/home/secureyeoman/.secureyeoman

# Print the secret stored under $1, generating it on first use.
persisted_secret() {
    if [ ! -s "$SECRETS_DIR/$1" ]; then
        (umask 077 && head -c 48 /dev/urandom | base64 | tr -d '+/=\n' > "$SECRETS_DIR/$1.tmp")
        mv "$SECRETS_DIR/$1.tmp" "$SECRETS_DIR/$1"
        echo "[entrypoint] Generated $1 in $SECRETS_DIR" >&2
    fi
    cat "$SECRETS_DIR/$1"
}

# sy-core refuses to listen beyond loopback without a strong JWT secret. With a
# read-only volume the operator has to supply one; sy-core says so.
if [ -z "${SECUREYEOMAN_JWT_SECRET:-}" ] && [ -w "$SECRETS_DIR" ]; then
    SECUREYEOMAN_JWT_SECRET="$(persisted_secret jwt_secret)"
    export SECUREYEOMAN_JWT_SECRET
fi

# The MCP service signs in to sy-core with this key. It runs in a container of its
# own as uid 1000, and compose gives both containers this volume to share the key.
MCP_KEY_DIR=/run/secureyeoman-mcp
if [ -d "$MCP_KEY_DIR" ]; then
    if [ -z "${MCP_CORE_API_KEY:-}" ]; then
        MCP_CORE_API_KEY="$(persisted_secret mcp_core_api_key)"
    fi
    export MCP_CORE_API_KEY
    (umask 077 && printf '%s' "$MCP_CORE_API_KEY" > "$MCP_KEY_DIR/core_api_key")
    chown 1000:1000 "$MCP_KEY_DIR/core_api_key"
fi

# --- Unified TLS env vars ---
# Support both TLS_* (unified) and SECUREYEOMAN_TLS_* (legacy) with unified taking precedence
export TLS_ENABLED="${TLS_ENABLED:-${SECUREYEOMAN_TLS_ENABLED:-false}}"
export TLS_CERT_PATH="${TLS_CERT_PATH:-${SECUREYEOMAN_TLS_CERT_PATH:-}}"
export TLS_KEY_PATH="${TLS_KEY_PATH:-${SECUREYEOMAN_TLS_KEY_PATH:-}}"
export TLS_DOMAIN="${TLS_DOMAIN:-localhost}"
export TLS_PORT="${TLS_PORT:-443}"

# --- Generate Caddyfile from template ---
if [ "$TLS_ENABLED" = "true" ]; then
    echo "TLS enabled — configuring Caddy reverse proxy..."

    # Site address and TLS directive for the Caddyfile
    if [ -n "$TLS_CERT_PATH" ] && [ -n "$TLS_KEY_PATH" ]; then
        echo "  Mode A: Using provided certificates"
        export CADDY_SITE_ADDRESS=":${TLS_PORT}"
        export CADDY_TLS_DIRECTIVE="tls ${TLS_CERT_PATH} ${TLS_KEY_PATH}"
        for _tls_file in "$TLS_CERT_PATH" "$TLS_KEY_PATH"; do
            gosu secureyeoman test -r "$_tls_file" || \
                echo "ERROR: Caddy runs as uid $(id -u secureyeoman), which cannot read $_tls_file; there will be no HTTPS"
        done
    else
        echo "  Mode B: Auto HTTPS (ACME) for domain ${TLS_DOMAIN}"
        # Caddy obtains a certificate only for a site with a name, and only
        # when it has no tls directive.
        export CADDY_SITE_ADDRESS="${TLS_DOMAIN}:${TLS_PORT}"
        export CADDY_TLS_DIRECTIVE=""
        # A host directory mounted here belongs to root, and Caddy keeps its certificates in it
        chown secureyeoman:secureyeoman /data/caddy 2>/dev/null || true
        if [ "$TLS_PORT" != "443" ]; then
            echo "  Warning: ACME validates over port 443; with TLS_PORT=${TLS_PORT}, 443 must be forwarded to it"
        fi
    fi

    envsubst < /etc/caddy/Caddyfile.template > /etc/caddy/Caddyfile

    # sy-core serves HTTP on 0.0.0.0:18789 for internal container traffic;
    # Caddy terminates TLS on 443 for external access.
    export SECUREYEOMAN_TLS_ENABLED="false"  # sy-core stays HTTP; Caddy terminates TLS
    export TLS_ENABLED="false"               # Ensure sy-core doesn't pick up TLS from env_file
    export TLS_TERMINATED_BY_PROXY="true"    # Tell sy-core TLS is handled by Caddy
    # Caddy reaches sy-core over loopback and overwrites X-Forwarded-For with
    # the real client; trusting it keeps rate limits and IP blocks per client
    # (otherwise every client is 127.0.0.1 and one can lock the rest out).
    export SECUREYEOMAN_TRUSTED_PROXIES="${SECUREYEOMAN_TRUSTED_PROXIES:-127.0.0.1,::1}"

    # Write supervisord override to enable caddy
    cat > /tmp/supervisord-caddy.conf <<OVERRIDE
[program:caddy]
autostart=true
OVERRIDE
else
    echo "TLS disabled — sy-core serves HTTP directly"
    # Ensure caddy stays off
    cat > /tmp/supervisord-caddy.conf <<OVERRIDE
[program:caddy]
autostart=false
OVERRIDE
fi

# ── Embedded PostgreSQL ─────────────────────────────────────────
# Skip embedded PG when DATABASE_URL or DATABASE_HOST names an external server.
# For HA deployments, set one of them to your external PostgreSQL.

_db_host="${DATABASE_HOST:-}"
_use_embedded_pg=true

if [ -n "${DATABASE_URL:-}" ]; then
  _use_embedded_pg=false
  echo "[entrypoint] Using external PostgreSQL from DATABASE_URL"
elif [ -n "$_db_host" ] && [ "$_db_host" != "localhost" ] && [ "$_db_host" != "127.0.0.1" ]; then
  _use_embedded_pg=false
  echo "[entrypoint] Using external PostgreSQL at $_db_host"
fi

if [ "$_use_embedded_pg" = "true" ]; then
  echo "[entrypoint] Starting embedded PostgreSQL..."

  export DATABASE_HOST="127.0.0.1"
  export DATABASE_PORT="5432"  # As in postgresql.conf; one from the env file is for another server
  export DATABASE_USER="${DATABASE_USER:-secureyeoman}"
  export DATABASE_NAME="${DATABASE_NAME:-secureyeoman}"

  # An empty DATABASE_URL would still win over the variables above.
  unset DATABASE_URL

  if [ -z "${POSTGRES_PASSWORD:-}" ]; then
    POSTGRES_PASSWORD="$(persisted_secret postgres_password)"
    export POSTGRES_PASSWORD
  fi

  # Ensure directories exist
  install -d -o postgres -g postgres -m 700 /var/lib/postgresql/data
  install -d -o postgres -g postgres -m 755 /run/postgresql

  # Initialize cluster if needed
  if [ ! -s /var/lib/postgresql/data/PG_VERSION ]; then
    echo "[entrypoint] Initializing PostgreSQL data directory..."
    gosu postgres initdb -D /var/lib/postgresql/data --auth-local=peer --auth-host=scram-sha-256 --encoding=UTF8 --locale=C.UTF-8 -U postgres
    cp /etc/postgresql/postgresql.conf /var/lib/postgresql/data/postgresql.conf
    # Allow local connections from secureyeoman user
    echo "host all all 127.0.0.1/32 scram-sha-256" >> /var/lib/postgresql/data/pg_hba.conf
  fi

  # Clean stale PID file from previous container crash/restart
  rm -f /var/lib/postgresql/data/postmaster.pid

  # Start postgres temporarily to create user/database
  gosu postgres pg_ctl -D /var/lib/postgresql/data -l /tmp/pg_init.log start -w -t 30

  # Create user and database if they don't exist
  gosu postgres psql -U postgres -tc "SELECT 1 FROM pg_roles WHERE rolname = '$DATABASE_USER'" | grep -q 1 || \
    gosu postgres psql -U postgres -c "CREATE ROLE \"$DATABASE_USER\" WITH LOGIN"

  # Set the password on every boot: an existing cluster still has the one from
  # when its role was created or last set. On stdin, so it is not in the
  # process list, and not logged as a slow statement either.
  gosu postgres psql -v ON_ERROR_STOP=1 -q -U postgres <<PWEOF
SET log_min_duration_statement = -1;
ALTER ROLE "$DATABASE_USER" WITH PASSWORD '$(printf '%s' "$POSTGRES_PASSWORD" | sed "s/'/''/g")';
PWEOF

  gosu postgres psql -U postgres -tc "SELECT 1 FROM pg_database WHERE datname = '$DATABASE_NAME'" | grep -q 1 || \
    gosu postgres psql -U postgres -c "CREATE DATABASE \"$DATABASE_NAME\" OWNER \"$DATABASE_USER\" ENCODING 'UTF8' TEMPLATE template0"

  # Install pgvector extension and grant ownership to app user
  gosu postgres psql -U postgres -d "$DATABASE_NAME" -c "CREATE EXTENSION IF NOT EXISTS vector"
  gosu postgres psql -U postgres -d "$DATABASE_NAME" -c "GRANT ALL ON SCHEMA public TO \"$DATABASE_USER\""
  gosu postgres psql -U postgres -d "$DATABASE_NAME" -c "ALTER DATABASE \"$DATABASE_NAME\" OWNER TO \"$DATABASE_USER\""
  gosu postgres psql -U postgres -d "$DATABASE_NAME" -c "GRANT CREATE ON DATABASE \"$DATABASE_NAME\" TO \"$DATABASE_USER\""
  # Make secureyeoman a superuser for extension management during migrations.
  # Embedded PG is only accessible from localhost — SUPERUSER is safe here.
  # Migrations (run by SY on startup) need it for CREATE EXTENSION, ALTER EXTENSION, etc.
  gosu postgres psql -U postgres -c "ALTER ROLE \"$DATABASE_USER\" WITH SUPERUSER"

  # Stop — supervisord will manage it from here
  gosu postgres pg_ctl -D /var/lib/postgresql/data stop -w -t 10

  # Enable postgres in supervisord
  cat > /tmp/supervisord-postgres.conf <<PGEOF
[program:postgres]
autostart=true
PGEOF

  echo "[entrypoint] Embedded PostgreSQL ready (user=$DATABASE_USER, db=$DATABASE_NAME)"
fi

# --- Ensure shared data volume is writable by secureyeoman ---
# The volume may have been created by another service (e.g. AGNOS) with different ownership.
# secureyeoman needs write access to share the token secret with the MCP sidecar.
chown secureyeoman:secureyeoman /home/secureyeoman/.secureyeoman 2>/dev/null || true

# --- Set the command for secureyeoman process ---
# $@ comes from CMD in Dockerfile (e.g. "secureyeoman start" or "node ... start")
export SY_CMD="$*"

exec supervisord -c /etc/supervisord.conf
