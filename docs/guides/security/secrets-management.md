# Secrets Management

Sensitive values (API keys, tokens, passwords) are read from environment variables. Secrets stored over the dashboard or the API are kept by the server and set in its environment. Where they are kept depends on the server.

| | `sy-core` (Rust) | TypeScript gateway |
|---|---|---|
| Stored in | PostgreSQL, table `security.policy`, **not encrypted** | The configured [backend](#backends-gateway) |
| After a restart | Loaded from the database again; a stored value replaces one from the environment | Depends on the backend, see below |
| Without a database | Nothing can be stored | The gateway does not start |

`sy-core` refuses to store variables that steer the server itself, such as `PATH`, `DATABASE_*`, `OIDC_*`, `SECUREYEOMAN_JWT_SECRET` or `MCP_CORE_API_KEY`. Set those in its environment.

## Backends (gateway)

The gateway reads its backend from the config file at startup. `sy-core` has no backends.

| Backend  | Description |
|----------|-------------|
| `auto`   | **Default.** The system keyring if there is one, otherwise like `env`. |
| `env`    | Reads environment variables. A secret stored over the dashboard or the API is lost at the next restart. |
| `keyring`| System OS keyring — macOS Keychain or Linux Secret Service. Requires `secret-tool` (Linux) or the `security` CLI (macOS). |
| `vault`  | OpenBao / HashiCorp Vault KV v2. Supports AppRole and static-token authentication. |
| `file`   | An encrypted file (AES-256-GCM), `secrets.enc` in `core.dataDir`. Its key is `SECUREYEOMAN_ENCRYPTION_KEY`: set it to 16 characters or more, else the gateway does not start. With another key later on it does not start either, because it cannot read the file. |

At startup the gateway takes its own secrets (token secret, admin password, audit signing key, encryption key, webhook secret and the keys of the default AI provider and its fallbacks) from the keyring, the file or Vault if they are not in the environment. It does not load any other stored secret into its environment, where most of the program looks for them. Set such keys in the environment if they have to work after a restart.

### Configuration

```yaml
# ~/.secureyeoman/config.yaml
security:
  secretBackend: vault   # auto | env | keyring | vault | file

  vault:
    address: http://127.0.0.1:8200   # Vault / OpenBao URL
    mount: secret                     # KV v2 mount path
    namespace: ""                     # (optional) Vault Enterprise namespace
    roleIdEnv: VAULT_ROLE_ID          # env-var name holding AppRole role_id
    secretIdEnv: VAULT_SECRET_ID      # env-var name holding AppRole secret_id
    tokenEnv: VAULT_TOKEN             # env-var name holding a static token (overrides AppRole)
    fallback: true                    # false: do not start when Vault cannot be read
```

## Using Vault / OpenBao

### AppRole (recommended)

1. Enable AppRole auth on your Vault server:
   ```sh
   vault auth enable approle
   vault write auth/approle/role/secureyeoman \
     token_ttl=1h token_max_ttl=4h policies=secureyeoman
   ```

2. Export the credentials:
   ```sh
   export VAULT_ROLE_ID=$(vault read -field=role_id auth/approle/role/secureyeoman/role-id)
   export VAULT_SECRET_ID=$(vault write -field=secret_id -f auth/approle/role/secureyeoman/secret-id)
   ```

3. Set the backend:
   ```yaml
   security:
     secretBackend: vault
     vault:
       address: https://vault.example.com
       mount: secret
   ```

The application caches the short-lived token in memory and re-authenticates automatically on 403 responses (token expiry).

### Static Token

For development or CI:
```sh
export VAULT_TOKEN=my-dev-token
```
```yaml
security:
  secretBackend: vault
  vault:
    tokenEnv: VAULT_TOKEN
```

## Dashboard

**Administration → Secrets** shows the **Service API Keys**: the keys that SecureYeoman and its tools know by name, grouped by category, and your own under **Custom Secrets**.

- **List** — displays which secrets are stored (values are never shown)
- **Add** — enter a value for a known key, or a name (uppercase letters, digits and underscores) and a value for one of your own
- **Delete** — removes the secret

## REST API

| Method | Path | Description |
|--------|------|-------------|
| `GET`  | `/api/v1/secrets` | List secret names |
| `GET`  | `/api/v1/secrets/:name` | Check existence |
| `PUT`  | `/api/v1/secrets/:name` | Create / update `{ value }` |
| `DELETE` | `/api/v1/secrets/:name` | Delete |

Storing and deleting a secret is recorded as a `secret_access` event in the audit log.

## Secret Rotation (gateway)

`sy-core` does not rotate secrets. The gateway replaces the secrets it generated itself, which are those of its four own secrets that you did not set, when they reach their age:

| Secret | Rotated after |
|--------|---------------|
| Token secret | `tokenRotationIntervalDays`, 30 by default |
| Audit signing key | `signingKeyRotationIntervalDays`, 90 by default |
| Encryption key, webhook secret | 90 days |

```yaml
security:
  rotation:
    enabled: true                      # default: false
    checkIntervalMs: 3600000           # check every hour
    warningDaysBeforeExpiry: 7         # log a warning this many days before
    tokenRotationIntervalDays: 30
    signingKeyRotationIntervalDays: 90
```

Secrets you set yourself are listed, but they do not expire and the gateway does not replace them. That stays so when you remove them from the environment later.

The new value goes to the database and to the configured backend first, and is used from then on, after a restart too. If it cannot be stored there, the old one stays in use, the log says why, and the next check tries again. With Vault this is also so when Vault holds another value than the one in use; restart the gateway to use that one.

What becomes of the rest:

- **Sessions** go on. Tokens signed with the old token secret are accepted for `gateway.auth.refreshTokenExpirySeconds` (one day by default) after the rotation, also after a restart. Whoever has not used the dashboard in that time signs in again.
- **Stored data** stays readable: OAuth tokens, 2FA and SSO secrets, the credentials of MCP servers and the shared secrets of federation peers are encrypted with a key from the first token secret, which is kept for that. The gateway also keeps it when you change the token secret in Vault. (`SECUREYEOMAN_TOKEN_ENCRYPTION_KEY`, if set, is the key for the first three.)
- **The audit chain** stays valid. The replaced signing keys are kept to verify the older entries, and a `signing_key_rotated` entry marks each change.
- **Several gateways on one database** rotate a secret once. The other gateways take over a new token secret with the first request that needs it, and the rest at their next check.

At its first start the gateway stores the four secrets, encrypted with the administrator password, in its database (`internal.auto_secrets`), and so are the replaced ones that it keeps. From then on it starts with those, also when the environment has another value. Only a value that it takes from Vault replaces the one in the database.

**Administration → General → Key Rotation** shows the tracked secrets and can rotate one right away, also one that you set yourself; so can the API. The administrator password is not rotated. The stored secrets are encrypted with it, so they are lost when you change it.

| Method | Path | Description |
|--------|------|-------------|
| `GET`  | `/api/v1/admin/key-rotation` | Tracked secrets and their status |
| `POST` | `/api/v1/admin/key-rotation/:name/rotate` | Rotate one now |
