# Departmental Risk Register Guide

Per-department risk tracking with independent risk appetites, compliance targets, organizational hierarchies, and a centralized risk register. This guide covers setup, usage, and reporting. It works with `sy-core` and with the TypeScript gateway; where they differ, the text says so.

## Overview

The Departmental Risk Register extends SecureYeoman's risk assessment capabilities from organization-level to department-level. Each department has:

- **Risk appetite** — per-domain thresholds from 0 to 100; a score above its threshold is a breach
- **Compliance targets** — compliance goals per framework, with a status you set
- **Objectives** — prioritized business objectives
- **Register entries** — individual risk items with severity, likelihood, impact, mitigations, and status tracking

## Configuration

No additional configuration is required. Departments are shared by all users of the server; the tenant is not used to separate them.

## REST API

All endpoints are under `/api/v1/risk/` and require authentication. The examples leave out the address of the server and the `Authorization: Bearer` header. Requests with a body need `Content-Type: application/json`.

### Department Management

```bash
# Create a department
curl -X POST /api/v1/risk/departments \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Engineering",
    "description": "Software engineering division",
    "mission": "Build and maintain secure, reliable software",
    "objectives": [
      { "title": "Zero critical vulnerabilities", "priority": "high" }
    ],
    "riskAppetite": {
      "security": 30,
      "operational": 50,
      "compliance": 20
    },
    "complianceTargets": [
      { "framework": "SOC 2", "targetDate": "2027-06-30", "status": "in_progress" }
    ]
  }'

# List departments
curl /api/v1/risk/departments

# List the children of a department (parentId=null lists the top level)
curl "/api/v1/risk/departments?parentId=:id"

# Get department tree (TypeScript gateway only)
curl /api/v1/risk/departments/tree

# Update a department (riskAppetite is replaced as a whole: a domain left out becomes 50)
curl -X PUT /api/v1/risk/departments/:id \
  -H "Content-Type: application/json" \
  -d '{ "riskAppetite": { "security": 25, "operational": 50, "financial": 50, "compliance": 20, "reputational": 50 } }'

# Delete, together with its register entries and scores
curl -X DELETE "/api/v1/risk/departments/:id?force=true"
```

The appetite has five domains: `security`, `operational`, `financial`, `compliance` and `reputational`. A domain you do not set has the threshold 50. Without `force=true`, a department with open risks cannot be deleted.

### Register Entries

```bash
# Create a risk entry
curl -X POST /api/v1/risk/register \
  -H "Content-Type: application/json" \
  -d '{
    "departmentId": "dept-uuid",
    "title": "Unpatched production servers",
    "category": "security",
    "severity": "high",
    "likelihood": 4,
    "impact": 5,
    "owner": "security-team",
    "mitigations": [
      { "description": "Deploy patch automation", "status": "in_progress" }
    ]
  }'

# List with filters
curl "/api/v1/risk/register?departmentId=X&status=open&severity=critical&overdue=true"

# Close an entry
curl -X PATCH /api/v1/risk/register/:id/close
```

`departmentId`, `title`, `category`, `severity`, `likelihood` and `impact` are required.

| Field | Values |
|-------|--------|
| `category` | `security`, `operational`, `financial`, `compliance`, `reputational`, `strategic`, `technology`, `third_party`, `environmental`, `other` |
| `severity` | `critical`, `high`, `medium`, `low`, `info` |
| `likelihood`, `impact` | 1 to 5 |
| `status` | `open` (default), `in_progress`, `mitigated`, `accepted`, `closed`, `transferred` |
| mitigation `status` | `planned` (default), `in_progress`, `implemented`, `verified` |

### Scoring & Analysis

```bash
# Snapshot department score (computes domain scores, detects appetite breaches)
curl -X POST /api/v1/risk/departments/:id/snapshot

# Snapshot all departments (TypeScript gateway only)
curl -X POST /api/v1/risk/departments/snapshot-all

# Get department scorecard
curl /api/v1/risk/departments/:id/scorecard

# Get cross-department heatmap
curl /api/v1/risk/heatmap

# Get executive summary
curl /api/v1/risk/summary

# Get score trend (default 30 days)
curl "/api/v1/risk/departments/:id/trend?days=90"
```

A snapshot is taken on request. On the TypeScript gateway, a finished risk assessment of the department takes one too. The heatmap, the average score and the trend are read from the snapshots, so take one after you change the register.

### Reports

Choose the format with `format`: `json` (default), `html`, `md` or `csv`. The executive report has no `csv`, the register report only `json` and `csv`.

```bash
# Department scorecard report
curl "/api/v1/risk/reports/department/:id?format=html" > scorecard.html

# Register export
curl "/api/v1/risk/reports/register?format=csv&departmentId=X" > register.csv

# Executive report
curl "/api/v1/risk/reports/executive?format=md" > executive.md
```

## CLI

```bash
# Department management
secureyeoman risk departments list
secureyeoman risk departments show <id>
secureyeoman risk departments create --name "Legal" --mission "Ensure compliance"
secureyeoman risk departments delete <id> --force

# Register entries
secureyeoman risk register list --department <id> --status open --severity critical
secureyeoman risk register create --department <id> --title "..." --category security \
  --severity high --likelihood 4 --impact 5
secureyeoman risk register close <id>

# Cross-department views
secureyeoman risk heatmap
secureyeoman risk summary

# Reports
secureyeoman risk report <department-id> --format html --output scorecard.html
secureyeoman risk report executive --format md --output report.md
secureyeoman risk report register --format csv --output register.csv
```

`risk report` needs a target: the ID of a department, `executive` or `register`. All other commands take `--json` for machine-readable output.

## Dashboard

The register is under **Organization → Risk**. The **Organization** page appears after you turn on **Administration → Security → Organization**.

**Business Risks**:

- **Executive Risk Summary** — Departments, open, overdue and critical risks, breaches and average score, with an **Export** menu (JSON, HTML, Markdown)
- **Heatmap** — Latest domain scores of all departments. Click a cell to open its department

**Department Risks** — a list of departments with **New** and edit buttons. For the selected department:

- **Intent** — Mission, a chart of the current scores against the appetite, objectives, and the mitigations of its highest risks
- **Risk** — Scorecard, trend, and the risk register. You can filter the register by status, category and severity, change the status of an entry, delete it and add new ones
- **Snapshot** — Computes the scores from the register

## Score Computation

When a score snapshot is triggered:

1. The entries of the department with the status `open` or `in_progress` are read
2. The score of an entry is likelihood times impact, at most 25. The severity does not count
3. The score of a domain is the average of its entries, multiplied by 4 to give 0–100
4. The overall score is the average of the domain scores
5. Each domain score is compared against the department's `riskAppetite` threshold; breaches (score > threshold) are stored with the snapshot

## Alerts

A breach by itself sends no message. On the TypeScript gateway, a snapshot with a breach is checked against your [alert rules](notifications.md), so you need a rule on one of these metric paths:

| Metric path | Value |
|-------------|-------|
| `risk.appetite_breach.breachCount` | Number of breached domains |
| `risk.appetite_breach.overallScore` | Overall score of the department |
| `risk.appetite_breach.openRisks` | Open risks |
| `risk.appetite_breach.overdueRisks` | Overdue risks |

`sy-core` stores breaches but does not send alerts.

## Organizational Hierarchy

Departments support parent-child relationships via `parentId`, set through the API. Scores are not added up from children to parents. This supports organizational structures like:

```
Company
├── Engineering
│   ├── Frontend
│   └── Backend
├── Legal
│   ├── Compliance
│   └── Contracts
└── Finance
    ├── Accounting
    └── Treasury
```

## Authorization

All endpoints require authentication. Route permissions use the `risk` resource:

| Action | Permission |
|--------|-----------|
| List/read departments, scores, heatmap, summary | `risk:read` |
| Create/update/delete departments | `risk:write` |
| List/read register entries | `risk:read` |
| Create/update/delete/close register entries | `risk:write` |
| Generate reports | `risk:read` |
| Snapshot scores | `risk:write` |

On `sy-core`, the admin has both permissions and the auditor has `risk:read`. On the TypeScript gateway, only the admin has them unless you give them to a custom role.
