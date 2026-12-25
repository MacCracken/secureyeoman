# TLS / HTTPS Certificates

There are two ways to serve SecureYeoman over HTTPS:

1. **Caddy reverse proxy** (Docker) — Caddy, which is part of the container, handles HTTPS and passes requests on to the server over plain HTTP. Works with your own certificate or gets one through ACME.
2. **TLS in the TypeScript gateway** (without Docker) — The gateway serves HTTPS itself.

`sy-core` serves plain HTTP only, and does not start when its config file sets `[tls] enabled = true`. Outside the container, put a reverse proxy in front of it.

## Unified TLS Environment Variables

These variables are shared across SecureYeoman, Agnostic, and AGNOS:

| Variable | Description | Default |
|----------|-------------|---------|
| `TLS_ENABLED` | Enable Caddy TLS reverse proxy | `false` |
| `TLS_CERT_PATH` | Path to PEM certificate file, with the intermediate chain | — |
| `TLS_KEY_PATH` | Path to PEM private key file | — |
| `TLS_DOMAIN` | Domain for cert/ACME | `localhost` |
| `TLS_PORT` | TLS listen port | `443` |

Legacy `SECUREYEOMAN_TLS_*` variables are still supported; unified `TLS_*` vars take precedence.

## Caddy TLS (Docker — Recommended)

### Mode A — Provided Certificates

Supply your cert and key:

```bash
# .env.dev (or .env)
TLS_ENABLED=true
TLS_CERT_PATH=/app/certs/certificate.txt
TLS_KEY_PATH=/app/certs/private_key_decrypted.txt
TLS_DOMAIN=secureyeoman.example.com
```

The `./certs` directory is mounted read-only into the container at `/app/certs`.

### Mode B — Auto HTTPS (ACME)

Let Caddy obtain and renew certificates automatically via Let's Encrypt:

```bash
TLS_ENABLED=true
TLS_DOMAIN=secureyeoman.example.com
# No TLS_CERT_PATH / TLS_KEY_PATH — Caddy uses ACME
```

> Requires the domain to be publicly resolvable and port 443 reachable from the internet.

### Mode C — HTTP (Default)

When `TLS_ENABLED` is unset or `false`, Caddy is not started. The server answers over HTTP on port 18789.

### Architecture

Inside the container, **supervisord** manages these processes:

| Process | Port | Description |
|---------|------|-------------|
| `postgres` | 5432 | Built-in PostgreSQL (not started with an external database) |
| `caddy` | 443 (configurable) | TLS reverse proxy (only when `TLS_ENABLED=true`) |
| `llm_gateway` | 8088 | AGNOS LLM Gateway (127.0.0.1) |
| `agent_runtime` | 8090 | AGNOS Agent Runtime (127.0.0.1) |
| `secureyeoman` | 18789 | Main application, plain HTTP |

When TLS is enabled, the entrypoint:
1. Generates a Caddyfile from the template using `envsubst`
2. Keeps the server on plain HTTP and tells it that a proxy handles TLS (`TLS_TERMINATED_BY_PROXY=true`)
3. Lets the server trust the client address that Caddy reports (`SECUREYEOMAN_TRUSTED_PROXIES=127.0.0.1,::1`, unless you set it)
4. Enables the Caddy supervisord program

> Port 18789 stays reachable over plain HTTP: `docker-compose.yml` publishes it, and the other containers use it. Remove the port mapping if clients should only come in over HTTPS.

## TLS in the TypeScript Gateway

Without Docker, the gateway can serve HTTPS itself:

### Bring Your Own Cert

Supply your certificate and key files:

```yaml
# ~/.secureyeoman/config.yaml
gateway:
  tls:
    enabled: true
    certPath: /etc/ssl/certs/secureyeoman.crt    # certificate, with the intermediate chain
    keyPath: /etc/ssl/private/secureyeoman.key
    # caPath: /etc/ssl/certs/ca.crt   # enable mTLS (client cert verification)
```

> **`caPath` enables mTLS** — when set, the server requires every client to present a certificate signed by that CA, and refuses browsers that have none. Only set this if you explicitly want mutual TLS (e.g. machine-to-machine with client certs). Do **not** set `caPath` just to provide the intermediate chain — append the chain to the file in `certPath` instead.

A client with a certificate needs no token. The common name (CN) of the certificate is its user ID; it has the role assigned to that ID, or `operator` when there is none.

### Self-Signed Certificates (Development)

`secureyeoman start --tls` generates certificates in `~/.secureyeoman/dev-certs/` when the config names none. With this config they are generated at the first start:

```yaml
gateway:
  tls:
    enabled: true
    autoGenerate: true # generates certs in ~/.secureyeoman/data/tls/
```

- `ca-cert.pem`, `ca-key.pem` — self-signed CA
- `server-cert.pem`, `server-key.pem` — server certificate for `localhost` (signed by the CA)

> **Requires** `openssl` on `PATH`.

> Browsers do not know the generated CA and warn about the certificate. For anything but development, bring your own.

To try mTLS out, set `caPath` to the generated `ca-cert.pem`. Browsers are refused then. A client certificate for `curl` and other programs is made with the same CA:

```bash
cd ~/.secureyeoman/data/tls
openssl req -new -newkey rsa:2048 -nodes -keyout client-key.pem -out client.csr -subj "/CN=alice"
openssl x509 -req -in client.csr -CA ca-cert.pem -CAkey ca-key.pem -CAcreateserial \
  -out client-cert.pem -days 365

curl --cacert ca-cert.pem --cert client-cert.pem --key client-key.pem https://localhost:18789/health
```

### AWS ACM Wildcard Certificates

AWS Certificate Manager exports certs as plain-text PEM files. ACM-exported private keys are **encrypted with a passphrase** — you must decrypt before use:

```bash
# Export from ACM (note the passphrase you choose)
aws acm export-certificate \
  --certificate-arn arn:aws:acm:REGION:ACCOUNT:certificate/CERT-ID \
  --passphrase $(echo -n "yourpassphrase" | base64) \
  --region us-east-1 \
  --query PrivateKey --output text > certs/private_key.txt

# Decrypt (enter passphrase when prompted)
openssl rsa -in certs/private_key.txt -out certs/private_key_decrypted.txt
chmod 600 certs/private_key_decrypted.txt
```

ACM also provides the certificate and the chain (`--query Certificate` and `--query CertificateChain`). Put both into one file, the certificate first, and use it as `TLS_CERT_PATH` or `certPath`:

```bash
cat certs/certificate_leaf.txt certs/certificate_chain.txt > certs/certificate.txt
```

> **Note:** ACM-managed public certs (created inside ACM) cannot have their private key exported — they are only usable with AWS-native services (ALB, CloudFront, API Gateway). To use a cert on your own server you need an ACM Private CA cert, a Let's Encrypt cert, or another externally-managed cert.

> **Security:** Keep `certs/` in `.gitignore`. Never commit private keys.

## Certificate Expiry

The TypeScript gateway reads the expiry date of its certificate (via `openssl x509`) and warns 30 days ahead, in the dashboard and in risk assessments. A self-signed certificate that has expired is replaced at the next start.

`sy-core` does not know the expiry date: the certificate belongs to the proxy.

## Dashboard

**Security → Overview** includes a **TLS / HTTPS** status card showing:

| State | Display |
|-------|---------|
| TLS disabled | "Disabled" |
| Valid cert | "Valid · Nd" |
| Behind a proxy, expiry not known | "Enabled" |
| Expiring soon | "Expires in Nd" |
| Expired | "Cert expired" |
| Self-signed | "(self-signed)" added |

## REST API

| Method | Path | Description |
|--------|------|-------------|
| `GET`  | `/api/v1/security/tls` | Cert status (expiry, paths, flags) |
| `POST` | `/api/v1/security/tls/generate` | Generate the self-signed cert if there is none or it has expired. Not in production. TypeScript gateway only: `sy-core` answers 501 |

## Remote Access

SecureYeoman is **local-first by default**. The gateway only accepts connections from RFC 1918 private ranges and loopback (`127.0.0.1`, `10.x`, `172.16–31.x`, `192.168.x`). All other IPs get a `403` with the message "Dashboard is only accessible from local network".

To allow access from a routable IP (e.g. enterprise network, cloud VM, or custom hostname resolving to a public IP), set `SECUREYEOMAN_ALLOW_REMOTE_ACCESS=true`. **Always pair this with TLS** — accepting credentials over plain HTTP from a public network exposes session tokens to interception.

The TypeScript gateway also takes it from its config file:

```yaml
gateway:
  allowRemoteAccess: true
```

> When running in Docker, the server sees inter-container traffic as `::ffff:172.x.x.x` (IPv6-mapped IPv4). These addresses are correctly identified as private — inter-container proxy traffic does **not** require `allowRemoteAccess`.

### File Permissions in Docker

Caddy and the server run as the non-root user `secureyeoman` (UID 1001) inside the container. Private key files must be readable by that user when bind-mounted. There are three approaches, in order of preference:

**Option 1 — Match container UID (most secure)**

Set ownership and keep tight permissions:

```bash
sudo chown 1001 certs/private_key_decrypted.txt
sudo chmod 600 certs/private_key_decrypted.txt
```

**Option 2 — World-readable (dev only)**

Acceptable on a single-user dev machine where no other OS users can access the file:

```bash
chmod 644 certs/private_key_decrypted.txt
```

> Do not use `644` in shared or production environments.

**Option 3 — Secrets manager (production)**

Let your secrets manager write the key file where UID 1001 can read it, and mount that. SecureYeoman does not fetch the key itself.

## TypeScript Gateway: TLS via Environment Variables

The gateway takes its TLS settings from the environment too; they win over the config file:

```bash
TLS_ENABLED=true
TLS_CERT_PATH=/etc/ssl/certs/secureyeoman.crt
TLS_KEY_PATH=/etc/ssl/private/secureyeoman.key
SECUREYEOMAN_TLS_CA_PATH=/etc/ssl/certs/ca.crt    # enables mTLS
SECUREYEOMAN_TLS_AUTO_GENERATE=true               # self-signed certificate, see above
SECUREYEOMAN_ALLOW_REMOTE_ACCESS=true             # allow non-LAN access; pair with TLS
SECUREYEOMAN_CORS_ORIGINS=https://dev.yourdomain.com:3000    # comma-separated
```

## Dashboard Dev Server

The dashboard's dev server (port 3000) reads these from `.env.dev`:

```bash
VITE_GATEWAY_URL=http://sy-core:18789    # stays http behind Caddy; https:// only when the gateway serves TLS itself
VITE_ALLOWED_HOSTS=dev.yourdomain.com    # comma-separated; allows custom hostnames
VITE_TLS_CERT=certs/certificate.txt      # paths relative to repo root
VITE_TLS_KEY=certs/private_key_decrypted.txt
```

Without `VITE_TLS_CERT` and `VITE_TLS_KEY` it uses the files of `TLS_CERT_PATH` and `TLS_KEY_PATH`, with a leading `/app/` removed. Without either pair it serves plain HTTP.

> The key must be an **unencrypted** PEM key. Decrypt with `openssl rsa` first (see AWS ACM section above).

## MCP → Core over HTTPS

In Docker the MCP service reaches the server at `http://sy-core:18789`, also when Caddy serves HTTPS to the outside.

When `MCP_CORE_URL` is an `https://` address, the MCP service checks the certificate of core, and refuses the connection when the check fails, for example because the certificate is issued for another host name. It skips the check in two cases only:

- `NODE_ENV=development` is set for the MCP service, or
- `NODE_TLS_REJECT_UNAUTHORIZED=0` is set for it. Node then skips the check for all other HTTPS calls of the process too (web scraping, external APIs), so prefer the first.

> **WARNING:** Without the check anybody on the network path can pose as core and receive the service key. Use these settings only in development.

In production, let `MCP_CORE_URL` name a host that the certificate is issued for, and make a private CA known to the service with `NODE_EXTRA_CA_CERTS=/path/to/ca-cert.pem`.

## DNS

Add a DNS A record pointing your chosen hostname to your machine's IP. For local-only use, `/etc/hosts` works:

```
127.0.0.1  dev.secureyeoman.ai
```

## Trusting a Private CA (macOS / Linux)

If your certificate comes from a private CA, make the CA known to the machines that connect.

### macOS
```sh
sudo security add-trusted-cert -d -r trustRoot \
  -k /Library/Keychains/System.keychain ca-cert.pem
```

### Linux (Debian / Ubuntu)
```sh
sudo cp ca-cert.pem /usr/local/share/ca-certificates/secureyeoman.crt
sudo update-ca-certificates
```

### curl / httpie
```sh
curl --cacert ca-cert.pem https://secureyeoman.example.com/health
```
