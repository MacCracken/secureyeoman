# Enterprise Security Features

Six security features: security keys, emergency access, identity provisioning, access reviews, tenant quotas, and compliance reporting.

There are two servers, and they do not offer the same. The released binaries and the published container image contain the TypeScript gateway. `Dockerfile` and `docker-compose.yml` build the Rust server, `sy-core`. Differences are noted in each section.

## License Requirements

The gateway checks these only when `SECUREYEOMAN_LICENSE_ENFORCEMENT=true` is set and the trial is over; see [Licensing](../enterprise/licensing.md). `sy-core` does not check licenses.

| Feature | Tier | License Feature |
|---------|------|-----------------|
| WebAuthn/FIDO2 | Community | None |
| Break-Glass Emergency Access | Enterprise | `break_glass` |
| SCIM 2.0 Provisioning | Enterprise | `sso_saml` |
| Access Review & Entitlements | Enterprise | `compliance_governance` |
| Per-Tenant Quotas | Enterprise | `multi_tenancy` |
| Compliance SoA Generator | Enterprise | `compliance_governance` |

## WebAuthn/FIDO2

Hardware security keys and platform authenticators (Touch ID, Windows Hello). Available to all tiers with no license requirement. It is used over the API; the dashboard has no page or login button for it.

- On the gateway a key replaces the password: the `authenticate` endpoints need no token, and a successful check returns the tokens of a normal login. Only a user who has signed in can add a key, for their own account; an API key or an emergency session cannot.
- On `sy-core` it does not replace the login: every endpoint below needs a token. A successful check returns a new access token for the same user. API keys cannot use it.

The gateway supports ES256 (P-256 ECDSA) and RS256 keys, asks for a PIN or fingerprint each time, and rejects responses with a counter that did not increase.

The server needs to know the address that users open in the browser: set `SECUREYEOMAN_RP_ID` to the domain and `SECUREYEOMAN_RP_ORIGIN` to the full origin. The defaults on `sy-core` are `localhost` and `http://localhost:18789`. The gateway takes them from its public address (`SECUREYEOMAN_EXTERNAL_URL`), or from its own host and port.

### Endpoints

```
POST /api/v1/auth/webauthn/register/options    — Generate registration challenge
POST /api/v1/auth/webauthn/register/verify     — Verify registration response
POST /api/v1/auth/webauthn/authenticate/options — Generate authentication challenge
POST /api/v1/auth/webauthn/authenticate/verify  — Verify authentication response
GET  /api/v1/auth/webauthn/credentials          — List registered credentials
DELETE /api/v1/auth/webauthn/credentials/:id    — Remove a credential
```

### Usage

```bash
# 1. Get registration options (returns challenge + RP info)
curl -X POST http://localhost:18789/api/v1/auth/webauthn/register/options \
  -H 'Authorization: Bearer <token>'

# 2. Pass the options to navigator.credentials.create(), then verify.
#    sy-core takes the credential itself:
curl -X POST http://localhost:18789/api/v1/auth/webauthn/register/verify \
  -H 'Authorization: Bearer <token>' \
  -H 'Content-Type: application/json' \
  -d '{"id": "...", "rawId": "...", "response": {...}, "type": "public-key"}'
```

The gateway takes the challenge as well: `{"challenge": "...", "response": {"id": "...", "rawId": "...", "response": {...}, "type": "public-key"}}`. The same difference applies to `authenticate/verify`.

## Break-Glass Emergency Access

Provides emergency administrative access when nobody can sign in. An administrator creates a 256-bit recovery key beforehand and stores it offline; the server keeps only its SHA-256 hash. Whoever has the key gets an administrator's token that is valid for one hour. Creating a key, using it, failed attempts and revocations are written to the audit log.

### Endpoints

```
POST /api/v1/admin/break-glass/rotate     — Create a recovery key; the previous one stops working (admin)
POST /api/v1/auth/break-glass             — Exchange the recovery key for a token (no login needed)
GET  /api/v1/admin/break-glass/sessions   — List emergency sessions (admin)
POST /api/v1/admin/break-glass/revoke/:id — End a session (admin)
```

The recovery key is shown only once, in the answer of `rotate`. On `sy-core`, `rotate` needs an administrator's token that is not limited to a scope. The body of `/api/v1/auth/break-glass` is `{"recoveryKey": "..."}`.

`/api/v1/auth/break-glass` accepts 5 requests per address in 15 minutes on the gateway. On `sy-core` it shares the limit of 5 requests a minute with the other login endpoints.

### CLI

```bash
# Beforehand, as an administrator: create the recovery key and store it offline
export SECUREYEOMAN_TOKEN=<admin-token>
secureyeoman break-glass rotate

# In an emergency: asks for the recovery key and prints the token
secureyeoman break-glass        # or: secureyeoman bg

# From a script
secureyeoman break-glass --json < recovery-key.txt
```

`--key <key>` works too, but other users of the machine can read it in the process list. After the emergency, run `rotate` again and revoke the session.

## SCIM 2.0 Provisioning

SCIM 2.0 server for automated user and group provisioning from identity providers (Okta, Azure AD, OneLogin, etc.). Lists can be filtered with `attribute eq "value"`, and PATCH takes PatchOp for partial updates.

### Endpoints

```
GET    /api/v1/scim/v2/Users                    — List/filter users
POST   /api/v1/scim/v2/Users                    — Create user
GET    /api/v1/scim/v2/Users/:id                — Get user
PUT    /api/v1/scim/v2/Users/:id                — Replace user
PATCH  /api/v1/scim/v2/Users/:id                — Patch user
DELETE /api/v1/scim/v2/Users/:id                — Deactivate user
GET    /api/v1/scim/v2/Groups                   — List/filter groups
POST   /api/v1/scim/v2/Groups                   — Create group
GET    /api/v1/scim/v2/Groups/:id               — Get group
PUT    /api/v1/scim/v2/Groups/:id               — Replace group
PATCH  /api/v1/scim/v2/Groups/:id               — Patch group
DELETE /api/v1/scim/v2/Groups/:id               — Delete group
GET    /api/v1/scim/v2/ServiceProviderConfig    — SCIM capabilities
GET    /api/v1/scim/v2/ResourceTypes            — Supported resource types
GET    /api/v1/scim/v2/Schemas                  — SCIM schemas
```

SCIM endpoints authenticate via bearer token, which needs administrator rights. Configure your IdP with the base URL `https://your-host/api/v1/scim/v2/` and that token.

## Access Review & Entitlement Reporting

Campaign-based access reviews for periodic entitlement certification. A new campaign records the roles, API keys and tenant memberships of all users and is `in_review` until it is `closed` or `expired`. When it is closed, the roles and API keys with the decision `revoke` are revoked. Tenant memberships are only recorded; they cannot be revoked this way.

### Endpoints

```
POST /api/v1/security/access-review/campaigns          — Create a campaign
GET  /api/v1/security/access-review/campaigns          — List campaigns
GET  /api/v1/security/access-review/campaigns/:id      — Get a campaign with its entitlements and decisions
POST /api/v1/security/access-review/campaigns/:id/decisions — Submit the decision on one entitlement
POST /api/v1/security/access-review/campaigns/:id/close — Close campaign (triggers revocation)
GET  /api/v1/security/access-review/entitlements       — What everyone has access to now
```

### Usage

```bash
# Create a review campaign
curl -X POST http://localhost:18789/api/v1/security/access-review/campaigns \
  -H 'Authorization: Bearer <admin-token>' \
  -H 'Content-Type: application/json' \
  -d '{"name": "Q1 2026 Access Review", "reviewerIds": ["admin"], "expiryDays": 30}'

# Submit a decision, one request for each entitlement
curl -X POST http://localhost:18789/api/v1/security/access-review/campaigns/{id}/decisions \
  -H 'Authorization: Bearer <reviewer-token>' \
  -H 'Content-Type: application/json' \
  -d '{"entitlementId": "...", "decision": "revoke", "justification": "Left the team"}'
```

`name` and `reviewerIds` are required; only the listed reviewers can submit decisions. `decision` is `approve`, `revoke` or `flag`. Without `expiryDays` a campaign expires after 30 days. `scope` is an optional note and does not limit what is reviewed.

## Per-Tenant Rate Limiting & Token Budgets

Request limits per minute and hour and token budgets per day and month, stored for each tenant. **They are not enforced:** neither server counts requests or tokens against them. The endpoints exist only on the gateway.

### Endpoints

```
GET    /api/v1/tenants/:tenantId/quotas           — Get limits and usage counters
PUT    /api/v1/tenants/:tenantId/quotas           — Set request limits and token budgets
DELETE /api/v1/tenants/:tenantId/quotas           — Return to the default limits
GET    /api/v1/tenants/:tenantId/usage            — Get usage counters
POST   /api/v1/tenants/:tenantId/usage/reset      — Reset usage counters
GET    /api/v1/tenants/:tenantId/usage/tokens     — Token usage records
```

### Usage

```bash
# Set rate limits and token budgets for a tenant
curl -X PUT http://localhost:18789/api/v1/tenants/tenant-1/quotas \
  -H 'Authorization: Bearer <admin-token>' \
  -H 'Content-Type: application/json' \
  -d '{"requestsPerMinute": 60, "requestsPerHour": 1000, "tokensPerDay": 500000, "tokensPerMonth": 10000000}'
```

## Compliance SoA Generator

Generates a Statement of Applicability mapping SecureYeoman capabilities to controls across five compliance frameworks. Covers 73 controls total. Each control is `implemented`, `partial` or `not_implemented`, and its narrative says what is missing or left to the operator; most are partial. The coverage counts only what is implemented. The statement describes the gateway, not how an installation is configured. The endpoints work on the gateway; `sy-core` answers 501.

| Framework | Name in the API | Controls |
|-----------|-----------------|----------|
| NIST 800-53 | `nist-800-53` | Access Control, Audit, System Integrity, etc. |
| SOC 2 | `soc2` | Trust Services Criteria (CC series) |
| ISO 27001 | `iso27001` | Annex A controls |
| HIPAA | `hipaa` | Administrative, Physical, Technical Safeguards |
| EU AI Act | `eu-ai-act` | Risk management, transparency, human oversight |

### Endpoints

```
GET  /api/v1/compliance/soa                     — Full SoA (JSON)
GET  /api/v1/compliance/soa/markdown            — Full SoA (Markdown)
GET  /api/v1/compliance/soa/summary             — Coverage of each framework
GET  /api/v1/compliance/soa/:framework          — SoA for one framework (JSON)
GET  /api/v1/compliance/soa/:framework/markdown — SoA for one framework (Markdown)
GET  /api/v1/compliance/soa/:framework/summary  — Coverage of one framework
```

```bash
# Generate a HIPAA-only SoA in Markdown
curl http://localhost:18789/api/v1/compliance/soa/hipaa/markdown \
  -H 'Authorization: Bearer <token>'
```

`secureyeoman sbom compliance --framework hipaa` prints the control mapping without a server.
