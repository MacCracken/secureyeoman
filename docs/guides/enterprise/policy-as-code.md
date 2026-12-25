# Policy-as-Code Guide

Policy bundles are sets of Rego and CEL policies that are kept in a Git repository and deployed to [OPA](https://www.openpolicyagent.org/).

**No server can deploy or evaluate a bundle today.**

- `sy-core`, the Rust server, lists the bundles and deployments in its database. It has neither an OPA client nor access to a Git repository: syncing, deploying, evaluating, rolling back and reading the repository are answered with 501. Nothing it offers creates a bundle, so the lists are empty on a new installation.
- The TypeScript gateway has no policy-as-code endpoints.

The `policyAsCode` section of the configuration has no effect on either server. There is no page for bundles in the dashboard.

To have Rego evaluated, use the `rego` field of the policies and boundaries in an intent document. The TypeScript gateway checks those with OPA, see [AI Governance](../security/ai-governance.md#governance-hardening).

## API Reference (`sy-core`)

| Method   | Path                                            | Description                                            |
| -------- | ----------------------------------------------- | ------------------------------------------------------ |
| `GET`    | `/api/v1/policy-as-code/bundles`                | List bundles (`?name=`, `limit`, `offset`)             |
| `GET`    | `/api/v1/policy-as-code/bundles/:id`            | Get a bundle                                           |
| `DELETE` | `/api/v1/policy-as-code/bundles/:id`            | Delete a bundle                                        |
| `GET`    | `/api/v1/policy-as-code/deployments`            | List deployments, newest first (`?bundleName=`, `limit`) |
| `POST`   | `/api/v1/policy-as-code/bundles/:id/deploy`     | Answers 501                                            |
| `POST`   | `/api/v1/policy-as-code/rollback`               | Answers 501                                            |
| `POST`   | `/api/v1/policy-as-code/evaluate`               | Answers 501                                            |
| `POST`   | `/api/v1/policy-as-code/sync`                   | Answers 501                                            |
| `GET`    | `/api/v1/policy-as-code/repo`                   | Answers 501                                            |

On the command line, `secureyeoman pac bundles`, `pac show <bundleId>` and `pac deployments` do the same. The other `pac` commands end with an error.
