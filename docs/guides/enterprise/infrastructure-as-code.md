# Infrastructure-as-Code Guide

`sy-core`, the Rust server, has a small library of infrastructure templates and a record of deployments:

- List and read the built-in Terraform templates for security controls
- Find the templates that belong to a control of a security reference architecture (SRA)
- Record deployments that your own pipeline has carried out, and list them

It runs no infrastructure tool itself. It also cannot read templates from a Git repository or validate them: those requests are answered with 501. The `iac` section of the configuration has no effect.

The TypeScript gateway has none of these endpoints. There is no page for templates in the dashboard.

## Built-in Templates

| ID | Template | Cloud | SRA Control | Description |
|----|----------|-------|-------------|-------------|
| `builtin-aws-guardduty` | `aws-guardduty-org` | AWS | aws-sra-002 | GuardDuty across an AWS Organization |
| `builtin-aws-cloudtrail` | `aws-cloudtrail-org` | AWS | aws-sra-003 | Organization-wide CloudTrail |
| `builtin-aws-config` | `aws-config-org` | AWS | aws-sra-004 | AWS Config with compliance rules |
| `builtin-azure-security-center` | `azure-defender` | Azure | mcra-001 | Microsoft Defender for Cloud |
| `builtin-gcp-org-policy` | `gcp-org-policies` | GCP | cisa-zta-001 | GCP organization policies |

A built-in template that you delete is there again after the next start of the server.

## API Reference

All requests need a token.

```bash
SY=http://localhost:18789
AUTH="Authorization: Bearer $TOKEN"
```

### Templates

```bash
# List templates (filterable by tool, cloudProvider, category, sraControlId)
curl -H "$AUTH" "$SY/api/v1/iac/templates?tool=terraform&cloudProvider=aws"

# Get a template with its files
curl -H "$AUTH" $SY/api/v1/iac/templates/builtin-aws-guardduty

# Templates that remediate a control
curl -H "$AUTH" $SY/api/v1/iac/sra/aws-sra-002/templates

# Delete a template
curl -X DELETE -H "$AUTH" $SY/api/v1/iac/templates/<id>
```

### Deployments

```bash
# Record a deployment
curl -X POST $SY/api/v1/iac/deployments \
  -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{
    "templateId": "builtin-aws-guardduty",
    "templateName": "aws-guardduty-org",
    "status": "applied",
    "resourcesCreated": 5,
    "deployedBy": "ci-pipeline"
  }'

# List deployments
curl -H "$AUTH" "$SY/api/v1/iac/deployments?templateName=aws-guardduty-org"

# Get deployment by ID
curl -H "$AUTH" $SY/api/v1/iac/deployments/<id>
```

`templateId`, `templateName` and `status` are required. `status` is one of `pending`, `planning`, `applying`, `applied`, `failed`, `destroyed` or `rolled_back`. Optional: `templateVersion`, `variables`, `planOutput`, `applyOutput`, `resourcesModified` and `resourcesDestroyed`. Do not put secrets into `variables` or the outputs: they are stored as they are.

The last 100 deployments of a template are kept.

### Command Line

```bash
secureyeoman iac templates
secureyeoman iac show builtin-aws-guardduty
secureyeoman iac deployments
```

`iac sync`, `iac validate` and `iac repo` end with an error, because no server can do this.

## CI/CD Integration

Record what a pipeline has deployed:

```yaml
# Step of a GitHub Actions job
- name: Record the deployment
  run: |
    curl -sf -X POST "$SECUREYEOMAN_URL/api/v1/iac/deployments" \
      -H "X-API-Key: ${{ secrets.SECUREYEOMAN_API_KEY }}" \
      -H 'Content-Type: application/json' \
      -d '{"templateId": "builtin-aws-guardduty", "templateName": "aws-guardduty-org", "status": "applied"}'
```
