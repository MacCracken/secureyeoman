# Multi-Tenancy

SecureYeoman keeps a list of tenants that administrators manage over the API and the command line. A `default` tenant is always present and requires no configuration.

> **Tenants do not separate data yet.** Neither server assigns users or requests to a tenant, and the database has no row-level security policies. Everything belongs to the `default` tenant, also after you create others. To keep the data of several organisations apart, run one SecureYeoman instance with its own database for each.

---

## Concepts

| Concept | Description |
|---------|-------------|
| **Tenant** | A record of an organisation with its own slug, plan label and metadata |
| **Slug** | A URL-safe, unique identifier (`acme-corp`, `internal-qa`) |
| **Plan** | An arbitrary label (`free`, `pro`, `enterprise`) for your own use; the default is `free` |
| **`default` tenant** | The built-in tenant — cannot be deleted. All single-tenant deployments use this transparently |

---

## Prerequisites

- An administrator's token for all tenant management operations
- On the TypeScript gateway with license enforcement switched on: a license with `multi_tenancy`

---

## Creating a Tenant

The dashboard has no page for tenants.

### Command line

```bash
secureyeoman tenant create "Acme Corp" --slug acme-corp --plan enterprise
```

Without `--slug` the command makes one from the name.

### API

```bash
curl -X POST https://your-instance/api/v1/admin/tenants \
  -H "Authorization: Bearer <admin-jwt>" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Acme Corp",
    "slug": "acme-corp",
    "plan": "enterprise"
  }'
```

Response (201):
```json
{
  "tenant": {
    "id": "01959abc-...",
    "name": "Acme Corp",
    "slug": "acme-corp",
    "plan": "enterprise",
    "metadata": {},
    "createdAt": 1709123456789,
    "updatedAt": 1709123456789
  }
}
```

**Slug rules**: lowercase letters, digits, and hyphens; no leading or trailing hyphens; 1–63 characters. Invalid slugs return 400.

---

## Listing Tenants

```bash
curl -H "Authorization: Bearer <admin-jwt>" \
  "https://your-instance/api/v1/admin/tenants?limit=50&offset=0"
```

Returns `{ tenants: [...], total: N, limit: 50, offset: 0 }`. The command `secureyeoman tenant list` shows the same.

---

## Updating a Tenant

You can update `name`, `plan`, or arbitrary `metadata`. The slug is immutable after creation.

```bash
curl -X PUT https://your-instance/api/v1/admin/tenants/<id> \
  -H "Authorization: Bearer <admin-jwt>" \
  -H "Content-Type: application/json" \
  -d '{ "plan": "pro", "metadata": { "salesforceid": "001XX000003GYn2" } }'
```

---

## Deleting a Tenant

```bash
curl -X DELETE -H "Authorization: Bearer <admin-jwt>" \
  https://your-instance/api/v1/admin/tenants/<id>
```

Returns 204 on success. Returns 400 if you attempt to delete the `default` tenant — it cannot be removed.

Only the record of the tenant is deleted. The command is `secureyeoman tenant delete <id>`.

---

## API Reference

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/admin/tenants` | List tenants (supports `limit`, `offset`) |
| `POST` | `/api/v1/admin/tenants` | Create tenant |
| `GET` | `/api/v1/admin/tenants/:id` | Get tenant by ID |
| `PUT` | `/api/v1/admin/tenants/:id` | Update tenant (name, plan, metadata) |
| `DELETE` | `/api/v1/admin/tenants/:id` | Delete tenant (fails for `default`) |

---

## Data Isolation

Many tables have a `tenant_id` column with the default `'default'`, among them:

- `soul.personalities`
- `chat.conversations`
- `brain.memories` / `brain.knowledge`
- `audit.entries`
- `task.tasks`
- `auth.users` / `auth.api_keys`
- `workspace.workspaces`

The schema has no `CREATE POLICY` statement, so PostgreSQL does not restrict who reads which rows. What a user may see is decided by their role alone.

Request limits and token budgets for each tenant can be stored on the TypeScript gateway, but nothing enforces them; see [Enterprise Security](enterprise-security.md#per-tenant-rate-limiting--token-budgets).

---

## Single-Tenant Deployments

In a standard single-instance deployment, the `default` tenant is used transparently — you do not need to manage tenants at all.

---

## Audit Trail

Tenant lifecycle events are written to the audit chain:

| Event | Level | When |
|-------|-------|------|
| `tenant_created` | info | New tenant created |
| `tenant_deleted` | warn | Tenant deleted |

View these in the dashboard under **Security → Reports & Logs**.

---

## Security Considerations

- All tenant management routes require administrator rights — RBAC rejects operator/viewer tokens
- Slugs are permanent — there is no rename operation. Choose slugs carefully
- The `metadata` field is arbitrary JSON — do not store sensitive credentials here (use [secrets](secrets-management.md))
