# Security Guides

## Architecture

- [Security Model](security-model.md) — Threat model, defense-in-depth, security controls
- [Enterprise Security](enterprise-security.md) — Enterprise security overview

## Authentication & Authorization

- [SSO](sso-saml.md) — Signing in through an OpenID Connect provider; what is missing for SAML
- [Multi-Tenancy](multi-tenancy.md) — Tenant records; tenants do not separate data
- [Rate Limiting](rate-limiting.md) — Request limits and how to set them

## Data Protection

- [Data Loss Prevention](data-loss-prevention.md) — Classification, policy checks and watermarks on request
- [Secrets Management](secrets-management.md) — Where secrets are kept, and rotation
- [TLS Certificates](tls-certificates.md) — HTTPS setup, mTLS, certificates
- [Confidential Computing](confidential-computing.md) — What the TEE settings do, and what they do not

## Execution Safety

- [Sandbox Profiles](sandbox-profiles.md) — Limits to copy into the sandbox settings
- [Sandbox & Artifact Scanning](sandbox-artifact-scanning.md) — Scanning code and files on request

## AI Safety

- [Content Guardrails](content-guardrails.md) — PII, toxicity, topic restrictions
- [Constitutional AI](constitutional-ai.md) — Self-critique, revision, DPO training
- [AI Governance](ai-governance.md) — Prompt security, autonomy levels, OPA policies
- [Responsible AI](responsible-ai.md) — Fairness, explanations, model cards

## Testing

- [Security Testing](security-testing.md) — The project's security, load and smoke tests
- [Security Toolkit](security-toolkit.md) — Kali tools (nmap, nuclei, sqlmap, etc.)
