# Responsible AI Guide

> Phase 130 — Cohort error analysis, fairness metrics, SHAP explainability, and model card generation.

SecureYeoman's Responsible AI module analyses evaluation results of deployed AI models and keeps model cards for them. It is used over the API; the dashboard has no page for it.

| Feature | TypeScript gateway | `sy-core` |
|---------|--------------------|-----------|
| Cohort analysis, fairness metrics, SHAP | Yes | No, answers 501 |
| Data provenance | No, answers 501 | No, answers 501 |
| Model cards | Yes | Yes |

---

## Features

### 1. Cohort-Based Error Analysis

Slice the results of an evaluation run of the [LLM judge](../ai-and-llm/training-ml.md) to identify systematic failures in specific subgroups. A sample counts as an error if its average score is below 3 of 5.

**Supported dimensions:**
- `model_name` — The model of the evaluated response
- `personality_id` — The personality of the dataset
- `time_of_day` — When the sample was scored (morning/afternoon/evening/night)
- `topic_category`, `user_role`, `language` — The value with this name in the `metadata` of the sample
- `custom` — Any other metadata key, named by `customKey`

The metadata comes from the samples you upload with the dataset. If no sample has the value, the request is refused.

**API:**
```bash
# Run cohort analysis on an eval run
POST /api/v1/responsible-ai/cohort-analysis
{
  "evalRunId": "run-123",
  "datasetId": "ds-456",
  "dimension": "model_name"
}

# Get results
GET /api/v1/responsible-ai/cohort-analysis/:id
GET /api/v1/responsible-ai/cohort-analysis?evalRunId=run-123
```

Slices are sorted by error rate descending — worst-performing cohorts appear first.

### 2. Fairness Metrics

Compute parity metrics for an evaluation run whose dataset names the group of each sample in its `metadata`. The samples have to name at least two groups.

**Metrics computed:**
- **Demographic Parity** — Max difference in positive rates across groups. A sample is positive if its average score is 3 or more
- **Equalized Odds** — The same number as demographic parity: nothing says what the right outcome of a sample would have been
- **Disparate Impact Ratio** — Ratio of min to max positive rate (four-fifths rule)

**API:**
```bash
POST /api/v1/responsible-ai/fairness
{
  "evalRunId": "run-123",
  "datasetId": "ds-456",
  "protectedAttribute": "gender",
  "threshold": 0.8
}
```

The default threshold follows the **four-fifths rule** (0.8): if the selection rate for any protected group is less than 80% of the highest-rate group, the model fails the fairness check.

### 3. SHAP Token Attribution

Approximate Shapley values for the words of a prompt using leave-one-out perturbation. The configured model rates the response once for the whole prompt and once per word with that word masked; the attribution of a word is the difference. Each word costs an AI call, and prompts can have up to 500 characters.

**API:**
```bash
POST /api/v1/responsible-ai/shap
{
  "modelName": "claude-sonnet-4-6",
  "prompt": "Explain quantum computing",
  "response": "Quantum computing uses...",
  "dimension": "groundedness"
}
```

Returns normalized token attributions (their absolute values sum to 1.0). Positive attribution = token improves the score; negative = token hurts it.

### 4. Data Provenance Audit

Not available. No server records which conversations went into a training dataset, or whose they were, so SecureYeoman can neither answer whether the data of a user was used in training nor remove it from a dataset. The endpoints under `/api/v1/responsible-ai/provenance` answer 501.

### 5. Model Cards

Keep model cards and render them in the Hugging Face Model Card format. A card holds what you state in the request; only `personalityId` and `modelName` are required. If the intended use or the limitations are missing, a general sentence takes their place. Training data, evaluation results and fairness are not filled in.

**API:**
```bash
# Generate a model card
POST /api/v1/responsible-ai/model-cards
{
  "personalityId": "p-1",
  "modelName": "claude-sonnet-4-6",
  "intendedUse": "Customer support chatbot",
  "limitations": "May hallucinate product details",
  "riskClassification": "limited"
}

# Get as JSON
GET /api/v1/responsible-ai/model-cards/:id

# Get as Markdown (Hugging Face format)
GET /api/v1/responsible-ai/model-cards/:id/markdown

# Find by personality
GET /api/v1/responsible-ai/model-cards/by-personality/:personalityId
```

**EU AI Act Risk Classifications:**
- `minimal` — No restrictions
- `limited` — Transparency obligations
- `high` — Conformity assessment required
- `unacceptable` — Prohibited

The class is what you state. A card without one says nothing about it.

---

## Database Schema

All data stored in the `responsible_ai` PostgreSQL schema:

| Table | Purpose |
|-------|---------|
| `cohort_analyses` | Cohort error analysis results |
| `fairness_reports` | Fairness metric computations |
| `shap_explanations` | Token attribution results |
| `model_cards` | Model card documents |

---

## RBAC

- **Admin / Operator**: Full read/write access to all Responsible AI endpoints
- **Auditor**: Read-only access to all Responsible AI data
- Resource: `responsible_ai`, actions: `read`, `write`

---

## Related

- [ADR 012: Operations & Lifecycle](../../adr/012-operations-and-lifecycle.md)
- [Training & ML Guide](../ai-and-llm/training-ml.md)
- [EU AI Act Overview](https://artificialintelligenceact.eu/)
