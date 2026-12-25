# Licensing Guide

SecureYeoman uses a **dual-license model**: AGPL-3.0 for open-source use, and a commercial license for enterprises that cannot accept AGPL terms.

---

## Which license applies to you?

| Situation | License |
|-----------|---------|
| Self-hosting for personal or internal use, publishing any modifications | **AGPL-3.0** (free) |
| Contributing to the open-source project | **AGPL-3.0** + CLA |
| Offering SecureYeoman as a hosted service to third parties | **Commercial license required** |
| Enterprise with internal policy that prohibits AGPL | **Commercial license required** |
| Academic research or non-profit use | **AGPL-3.0** (free) |

---

## Community Tier

No license key is needed for community use. All core features are available under AGPL-3.0:

- Full agent system (personalities, memories, skills)
- Integrations (Telegram, Slack, Discord, Gmail, GitHub, …)
- Workflow engine
- MCP tools and marketplace
- Audit chain, RBAC, rate limiting
- REST API and dashboard

---

## Licensed Features

By default **no server restricts anything**: every feature works without a key.

The TypeScript gateway restricts the features below only when `SECUREYEOMAN_LICENSE_ENFORCEMENT=true` is set (or `licensing.enforcement: true` in `secureyeoman.yaml`) and the trial is over. It then answers requests for them with `402 Payment Required`, unless the key contains the feature. `sy-core`, the Rust server, checks no licenses.

| Tier | Features |
|------|-----------|
| Pro | `advanced_brain`, `provider_management`, `computer_use`, `custom_integrations`, `prompt_engineering`, `batch_inference` |
| Enterprise | All of Pro, and `adaptive_learning`, `sso_saml`, `multi_tenancy`, `cicd_integration`, `advanced_observability`, `a2a_federation`, `swarm_orchestration`, `confidential_computing`, `audit_export`, `dlp_security`, `compliance_governance`, `supply_chain`, `ifran`, `break_glass`, `simulation`, `edge_fleet` |

---

## Setting a License Key

This applies to the TypeScript gateway. `sy-core` refuses keys through the API (501). It only repeats the tier in `SY_LICENSE_TIER` and the date in `SY_LICENSE_EXPIRY` in its license status, and does not verify them.

### Environment variable (recommended for production)

```bash
# In your .env file:
SECUREYEOMAN_LICENSE_KEY=<your-key>
```

The key is read at startup and must be a signed key (three parts separated by dots). A key from a payment provider has to be set in one of the ways below. These need no restart, and the server remembers the key.

### CLI

```bash
secureyeoman license set        # asks for the key
secureyeoman license status
```

### Dashboard

Navigate to **Administration → General**, card **License**. Click **Set license key**, paste the key into the input field, then click **Apply**.

The license card shows your current tier, organization, seat count, and expiry date. The licensed features are listed with green chips (available) or grey/locked chips (not included in your key). If your license expires within 30 days, a countdown banner appears. The seat count is shown only; the number of users is not limited.

### API

```bash
# Set key
curl -X POST http://localhost:18789/api/v1/license/key \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"key":"<your-key>"}'

# Read status
curl http://localhost:18789/api/v1/license/status \
  -H "Authorization: Bearer $TOKEN"
```

---

## Trial Period

On the TypeScript gateway, a new installation has a **30-day trial**: during that time all features work even if enforcement is switched on, as long as no key is set.

- The trial starts at the first start of the server
- The license card in the dashboard shows the number of days remaining
- After the trial, licensed features are restricted if enforcement is switched on
- A valid license key unlocks the features it contains, and ends the trial for the others if enforcement is switched on. Its expiry date is checked when the key is set and at every start of the server

The duration can be changed with `licensing.gracePeriodDays` in `secureyeoman.yaml` (default: 30, at most 365, 0 to disable the trial).

---

## Purchasing a Commercial License

There is no store at the moment, see [Payment Processing](payment-processing.md). For a commercial license, open an issue or contact the maintainers.

The dashboard shows upgrade buttons on the license card only if it was built with checkout addresses (`VITE_LEMONSQUEEZY_PRO_URL`, `VITE_LEMONSQUEEZY_SOLOPRENEUR_URL`, `VITE_LEMONSQUEEZY_ENTERPRISE_URL`). After such a purchase the key is applied automatically.

Signed keys are verified without a network connection. A key from LemonSqueezy is verified once with their API when you set it; the result is stored and used from then on.

---

## Maintainer: Issuing Keys

Keys are generated with the signing script. First-time setup:

```bash
# Generate the Ed25519 keypair (one-time; stores .license-private.pem)
npx tsx scripts/generate-license-key.ts --init
# Copy the printed public key into packages/core/src/licensing/license-manager.ts → PUBLIC_KEY_PEM
```

Issue a key:

```bash
npx tsx scripts/generate-license-key.ts \
  --org "Acme Corp" \
  --tier enterprise \
  --seats 50 \
  --features adaptive_learning,sso_saml,cicd_integration \
  --expires 365
```

`--features` accepts the names in the table under [Licensed Features](#licensed-features). The key contains only the features you name, whatever its tier.

The `--init` flag must only be run once. The private key in `.license-private.pem` must never be committed or shared.

---

## Contributor License Agreement

By submitting a pull request you agree to the CLA in `CONTRIBUTING.md`, which allows your contribution to be included in commercial distributions of SecureYeoman.

---

## References

- [LICENSE](../../../LICENSE) — AGPL-3.0 full text
- [ADR 012 — Operations & Lifecycle](../../adr/012-operations-and-lifecycle.md) — Architectural decision record
- [Getting Started](../getting-started/getting-started.md) — Installation and first run
