# Training & ML Pipeline Guide

SecureYeoman provides a complete training and ML pipeline system: adaptive learning with priority-weighted sampling and evaluation, dataset export for local model fine-tuning, and workflow-based ML pipeline orchestration with lineage tracking.

> **What runs where.** The TypeScript gateway, which the released binaries and the published container image contain, runs everything in this guide. The Rust server `sy-core`, which `Dockerfile` and `docker-compose.yml` in this repository build, exports datasets, scores conversations, stores preferences, computer-use episodes and experiments, answers approvals and shows lineage. It answers `501` where a job would have to run: creating and running distillation jobs, creating fine-tuning jobs, their logs, registration and resume, hyperparameter searches, the judge evaluations, online updates, refreshing and curating datasets, starting A/B tests, writing preference pairs to a file and the live stream. The ML workflow steps fail there.
>
> Creating, running and deleting distillation jobs and creating, registering and deleting fine-tuning jobs are the licensed feature `adaptive_learning`; the check applies only where license enforcement is switched on.
>
> The examples leave out the server address and the token. Add `http://127.0.0.1:18789` in front of the path and send `Authorization: Bearer <token>`.

---

## Table of Contents

- [Adaptive Learning Pipeline](#adaptive-learning-pipeline)
  - [Priority-Weighted Distillation Sampling](#priority-weighted-distillation-sampling)
  - [Conversation Quality Scoring](#conversation-quality-scoring)
  - [Factored Tool-Call Evaluation](#factored-tool-call-evaluation)
  - [Live Training Stream](#live-training-stream)
  - [Computer Use Episodes](#computer-use-episodes)
- [Dataset Export](#dataset-export)
  - [Prerequisites](#prerequisites)
  - [Export Formats](#export-formats)
  - [Using the Dashboard](#using-the-dashboard)
  - [Using the CLI](#using-the-cli)
  - [Local Training Pipeline](#local-training-pipeline)
  - [Embedding Training Approaches](#embedding-training-approaches)
- [ML Pipeline Orchestration](#ml-pipeline-orchestration)
  - [Step Reference](#step-reference)
  - [Pipeline Lineage](#pipeline-lineage)
  - [Built-in Templates](#built-in-templates)
- [Advanced Training](#advanced-training)
  - [DPO Training](#dpo-training)
  - [RLHF Training](#rlhf-training)
  - [Hyperparameter Search](#hyperparameter-search)
  - [Checkpoint Management](#checkpoint-management)
  - [Multi-GPU Setup](#multi-gpu-setup)
- [API Reference](#api-reference)

---

## Adaptive Learning Pipeline

SecureYeoman's adaptive learning pipeline adds four capabilities to distillation and fine-tuning: priority-weighted sampling, factored tool-call evaluation, counterfactual data generation, and a live training stream shown in the dashboard.

### Priority-Weighted Distillation Sampling

#### Configuration

When creating a distillation job via the API or dashboard, these fields control sampling:

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `priorityMode` | `'uniform' \| 'failure-first' \| 'success-first'` | `'uniform'` | Sampling order |
| `curriculumMode` | boolean | `false` | Stage-based ordering (simple to complex) |
| `counterfactualMode` | boolean | `false` | Generate synthetic recovery examples |
| `maxCounterfactualSamples` | number | `50` | Cap on synthetic samples per job |

`maxSamples` (default 500) limits the samples of a job, `exportFormat` is `sharegpt` (default) or `instruction`, and `personalityIds` narrows the conversations. The job asks the AI provider configured in SecureYeoman for the answers of `teacherModel`; `teacherProvider` is required and kept with the job, but does not switch the provider.

The server writes `outputPath` only inside its training directory, `training` in the data directory (`~/.secureyeoman/data/training`) or the one that `SECUREYEOMAN_TRAINING_DIR` names. A relative path starts there; any other path is refused. The same holds for the `outputDir` of curated datasets and the `path` of exported preference pairs.

#### Failure-first mode

Conversations with lower quality scores (closer to 0.0) are sampled first. This ensures the teacher LLM focuses on conversations where the system performed poorly.

```bash
curl -X POST /api/v1/training/distillation/jobs \
  -H 'Content-Type: application/json' \
  -d '{
    "name": "failure-first-run",
    "teacherProvider": "anthropic",
    "teacherModel": "claude-opus-4-6",
    "outputPath": "distillation.jsonl",
    "priorityMode": "failure-first",
    "maxSamples": 1000
  }'
```

This creates the job. Every job needs an `outputPath` of its own: one that exists, or that another unfinished job uses, is refused with `400`. Start the job with `POST /api/v1/training/distillation/jobs/<id>/run`, and read its state with `GET /api/v1/training/distillation/jobs/<id>`.

#### Curriculum mode

Conversations are processed in four stages, by their number of messages:
1. **Stage 1** (4 messages or fewer) -- basic interactions, at most 25% of `maxSamples` first; the rest of this stage comes last
2. **Stage 2** (5-10 messages) -- multi-turn dialogues
3. **Stage 3** (11-20 messages) -- longer conversations
4. **Stage 4** (>20 messages) -- complex multi-step interactions

Enable by setting `curriculumMode: true`.

#### Counterfactual generation

When `counterfactualMode: true`, the job also sends the last user message of conversations with a quality score below 0.5 to the teacher, the worst first, with a recovery prompt:

> "You are helping generate ideal training data. Given this conversation that ended poorly, provide the ideal assistant response for the final user turn."

Synthetic samples carry `"synthetic": true` and `source_conversation` in their line.

---

### Conversation Quality Scoring

The gateway scores new conversations every 5 minutes using:

```
score = 0.5
      - 0.15  per user message with a correction phrase
                ("that's wrong", "try again", "no,", "incorrect", "that's not", "wrong answer")
      - 0.10 x (injection_score - 0.5)  when injection_score > 0.5
      - 0.10 x (0.4 - average sentiment)  when the average sentiment is below 0.4
score = clamp(score, 0.0, 1.0)
```

`sy-core` uses the same formula, but only when you trigger the scoring, at most 200 conversations at a time.

**Lower score = higher training priority** in failure-first mode.

#### Manual scoring trigger

```bash
POST /api/v1/training/quality/score
# Response: { "scored": 42 }
```

#### View quality scores

```bash
GET /api/v1/training/quality?limit=100
# Response: { "conversations": [ { "conversationId", "qualityScore", "signalSource", "scoredAt" } ] }
```

---

### Factored Tool-Call Evaluation

#### Extended metrics

The `evaluation` workflow step ([below](#evaluation)) runs `EvaluationManager.runEvaluation()`, which returns:

| Metric | Description |
|--------|-------------|
| `exact_match` | Fraction of exact-string matches |
| `char_similarity` | Char-level Jaccard similarity |
| `tool_name_accuracy` | Fraction with correct tool selected |
| `tool_arg_match` | Average per-argument precision |
| `outcome_correctness` | Sandbox end-state match (optional) |
| `semantic_similarity` | Ollama embedding cosine similarity (optional) |

The step computes the first four. The last two are options of the class for code that calls it; neither the workflow step nor an HTTP route sets them.

#### Semantic similarity (optional)

Requires a running Ollama instance with `nomic-embed-text` model:

```typescript
const result = await evalManager.runEvaluation({
  samples,
  modelFn,
  semanticSimilarity: true,
  ollamaEmbedUrl: 'http://localhost:11434',
});
```

#### Outcome correctness (optional)

Provide a sandbox function that executes tool calls and returns a comparable result:

```typescript
const result = await evalManager.runEvaluation({
  samples,
  modelFn,
  sandboxFn: async (toolName, args) => {
    return executeTool(toolName, args);
  },
});
```

---

### Live Training Stream

#### SSE endpoint

Connect to `GET /api/v1/training/stream` to receive real-time events. The token goes in the `Authorization` header; a token in the address is not accepted.

```bash
curl -N http://127.0.0.1:18789/api/v1/training/stream \
  -H "Authorization: Bearer <token>"
# data: {"type":"throughput","value":12.4,"ts":1709123456789}
```

#### Event types

| Type | Source | Description |
|------|--------|-------------|
| `throughput` | DistillationManager | Samples/min, emitted every 10 samples |
| `agreement` | DistillationManager | Average char-Jaccard vs gold, every 10 samples |
| `reward` | Training routes | Emitted on each computer-use episode record |

The type `loss` is reserved, but nothing sends it: fine-tuning containers do not report into the stream. Read their output with the [log route](#3-monitor).

#### Dashboard Live tab

The **Live** sub-tab in the Training section shows:
- Loss chart (stays empty, see above)
- Reward trend chart
- Throughput KPI card (samples/min)
- Agreement rate KPI card
- Quality heatmap grid (red = needs training, green = well covered)

---

### Computer Use Episodes

The gateway records the desktop-control actions of a session as RL training episodes. Any client can add its own through the API.

#### Recording an episode

```bash
POST /api/v1/training/computer-use/episodes
Content-Type: application/json

{
  "sessionId": "session-abc",
  "skillName": "fill-form",
  "stateEncoding": { "url": "https://app.example.com/form", "fields": ["name", "email"] },
  "actionType": "click",
  "actionTarget": "#submit-btn",
  "actionValue": "",
  "reward": 1.0,
  "done": true
}
```

#### Listing episodes

```bash
GET /api/v1/training/computer-use/episodes?skillName=fill-form&limit=50
```

#### Skill breakdown stats

```bash
GET /api/v1/training/computer-use/stats
# Response:
# {
#   "skillBreakdown": [
#     { "skillName": "click", "episodeCount": 42, "successRate": 0.88, "avgReward": 0.76 }
#   ],
#   "totals": { "totalEpisodes": 42, "avgReward": 0.76 }
# }
```

#### Export for offline RL training

```bash
POST /api/v1/training/export
{ "format": "computer_use" }

# JSONL stream, one episode per line:
# {"format":"computer_use","id":"...","session_id":"...","skill_name":"...","state":{...},"action":{"type":"click","target":"#btn","value":""},"reward":1.0,"done":true,"created_at":"..."}
```

#### Deleting an episode

```bash
DELETE /api/v1/training/computer-use/episodes/:id
```

---

## Dataset Export

Export your SecureYeoman conversation history, memories, and knowledge entries as structured datasets for fine-tuning local LLMs and embedding models.

SecureYeoman accumulates rich conversational data as you interact with your AI personalities. The training export feature lets you turn that data into fine-tuning datasets compatible with:

- **LLaMA Factory** and **Unsloth** for chat model fine-tuning
- **sentence-transformers** for custom embedding models
- **Pre-training corpora** for continued pre-training or SimCSE contrastive training

The result is a closed local-AI loop: your own conversations train models that understand your domain, those models are served via Ollama, and Ollama is connected back as a provider in SecureYeoman.

### Prerequisites

1. **Enable training export** in Security settings:
   - Navigate to **Administration > Security > Training Data Export**
   - Switch on **Training Dataset Export**
   - Without this, the Training tab is hidden, and `POST /api/v1/training/export` and `POST /api/v1/training/preferences/export` answer `403`, also to the command line

2. **Have conversations.** The export skips single-message conversations (fewer than 2 messages), so you need at least some back-and-forth history.

3. For local training you will need Python 3.10+, and optionally Ollama installed locally.

### Export Formats

#### ShareGPT JSONL (recommended for chat fine-tuning)

Each line is a JSON object with a `conversations` array of `{ from, value }` turns. This is the most widely supported format for instruction-tuned chat models.

```jsonl
{"id":"conv-1","personality_id":"p-abc123","conversations":[{"from":"human","value":"What is the capital of France?"},{"from":"gpt","value":"The capital of France is Paris."}]}
{"id":"conv-2","personality_id":"p-abc123","conversations":[{"from":"human","value":"Summarise this document for me."},{"from":"gpt","value":"Sure. The document describes..."}]}
```

Compatible with: LLaMA Factory, Unsloth, axolotl.

#### Instruction JSONL (SFT pairs)

The format is called `instruction`. Each line is a question of the user and the answer right after it, in the fields `instruction` and `output`, with the `personality_id`. There is no `input` field.

```jsonl
{"instruction":"Translate to French: Hello, how are you?","output":"Bonjour, comment allez-vous ?","personality_id":"p-abc123"}
{"instruction":"Write a Python function that reverses a string","output":"def reverse(s):\n    return s[::-1]","personality_id":"p-abc123"}
```

Compatible with: Alpaca-style trainers that accept lines without `input`, LLaMA Factory, Unsloth.

#### Raw Text Corpus

Each conversation is a plain-text block with a heading and one line per message, followed by a blank line. Useful for continued pre-training or SimCSE contrastive learning on raw text.

```
=== Conversation conv-1 ===
[USER]: What is the capital of France?
[ASSISTANT]: The capital of France is Paris.

=== Conversation conv-2 ===
[USER]: Summarise this document for me.
[ASSISTANT]: Sure. The document describes...
```

Compatible with: sentence-transformers (SimCSE), any pre-training pipeline that ingests plain text.

### Using the Dashboard

1. Open **Developers** in the sidebar. The entry appears when Lifecycle Extensions, Experiments or Storybook is allowed under **Administration > Security**; the address `/developers` works without it.
2. Click the **Training** tab (only visible when Training Dataset Export is enabled).
3. The stats cards show how many conversations, memories, and knowledge entries are available.
4. Choose an **Export Format** (ShareGPT, instruction or raw text).
5. Optionally change **Max conversations** (up to 100,000). A date range is available on the command line and in the API.
6. Click **Download Dataset** -- the browser saves the file.

The Training tab also displays a Local Training Pipeline guide summarising the five-step loop described below.

#### Dashboard Training tabs

The tabs are Export, Distillation, Fine-tune, Live, Computer Use, Evaluation, Preferences, Experiments and Deployment.

The create-job form of the **Distillation** tab includes:
- **Priority Mode** -- dropdown (Uniform / Failure-first / Success-first)
- **Curriculum mode** -- checkbox
- **Counterfactual mode** -- checkbox + max samples input

The **Computer Use** tab shows:
- Stat cards (total episodes, avg reward, skill count)
- Skill breakdown table
- Session replay viewer (filter by session ID, view ordered action list with reward chips)

### Using the CLI

The `secureyeoman training export` command streams the dataset to stdout or writes it to a file.

#### Flags

| Flag | Description | Default |
|---|---|---|
| `--format` | `sharegpt`, `instruction`, or `raw` | `sharegpt` |
| `--out` | Output file path. Omit to stream to stdout | stdout |
| `--from` | Start timestamp (milliseconds since epoch) | none |
| `--to` | End timestamp (milliseconds since epoch) | none |
| `--personality-id` | Filter by personality UUID (repeatable) | all |
| `--limit` | Maximum number of conversations to export (max 100,000) | 10,000 |

#### Examples

Export all conversations as ShareGPT JSONL to a file:

```bash
secureyeoman training export --format sharegpt --out dataset.jsonl
```

Export only conversations from a specific personality in the last 30 days:

```bash
THIRTY_DAYS_AGO=$(date -d '30 days ago' +%s%3N)
secureyeoman training export \
  --format sharegpt \
  --personality-id 7f3a1c2d-... \
  --from $THIRTY_DAYS_AGO \
  --out personality-dataset.jsonl
```

Stream directly into a Python training script:

```bash
secureyeoman training export --format raw | python train_embeddings.py
```

Export instruction pairs with a limit:

```bash
secureyeoman training export --format instruction --limit 5000 --out instruction.jsonl
```

### Local Training Pipeline

The recommended five-step loop for training local models on your exported data.

#### Step 1: Export Conversations

```bash
secureyeoman training export --format sharegpt --out ~/training/dataset.jsonl
```

Check how many lines you have:

```bash
wc -l ~/training/dataset.jsonl
```

A dataset of 1,000+ conversations is enough to meaningfully shift model behaviour on a domain-specific task.

#### Step 2: Train an Embedding Model with sentence-transformers

Use your ShareGPT export to fine-tune a dense retrieval model. This improves vector memory recall for your specific domain.

```python
from sentence_transformers import SentenceTransformer, InputExample, losses
from torch.utils.data import DataLoader
import json

# Build question and answer pairs from the ShareGPT export
examples = []
with open("dataset.jsonl") as f:
    for line in f:
        conv = json.loads(line)
        turns = conv["conversations"]
        for i in range(0, len(turns) - 1, 2):
            human = turns[i]["value"]
            assistant = turns[i + 1]["value"]
            examples.append(InputExample(texts=[human, assistant]))

model = SentenceTransformer("sentence-transformers/all-MiniLM-L6-v2")
loader = DataLoader(examples, batch_size=16, shuffle=True)
loss = losses.MultipleNegativesRankingLoss(model)

model.fit(
    train_objectives=[(loader, loss)],
    epochs=3,
    warmup_steps=100,
    output_path="./my-embedding-model",
)
```

SecureYeoman's vector index is 384 wide, so choose a base model with 384 dimensions. `BAAI/bge-small-en-v1.5` is another one.

#### Step 3: Fine-tune a Chat Model

**With Unsloth (faster, less VRAM):**

```python
from unsloth import FastLanguageModel
import json

model, tokenizer = FastLanguageModel.from_pretrained(
    model_name="unsloth/Llama-3.2-3B-Instruct",
    max_seq_length=2048,
    load_in_4bit=True,
)

# Apply LoRA adapters
model = FastLanguageModel.get_peft_model(
    model,
    r=16,
    target_modules=["q_proj", "v_proj"],
    lora_alpha=16,
    lora_dropout=0,
)

# Load ShareGPT dataset
with open("dataset.jsonl") as f:
    dataset = [json.loads(l) for l in f]

# ... training loop using Unsloth's SFTTrainer wrapper
```

**With LLaMA Factory:**

```bash
# Convert dataset.jsonl to LLaMA Factory's expected location
cp dataset.jsonl ~/.llamafactory/data/my_dataset.jsonl

# Add to dataset_info.json, then run:
llamafactory-cli train \
  --model_name_or_path meta-llama/Llama-3.2-3B-Instruct \
  --dataset my_dataset \
  --template llama3 \
  --finetuning_type lora \
  --output_dir ./lora-output \
  --num_train_epochs 3
```

#### Step 4: Serve via Ollama

Create an Ollama Modelfile pointing at your fine-tuned weights or merged model:

```
# Modelfile
FROM ./merged-model-gguf/model.gguf
SYSTEM "You are a helpful assistant trained on domain-specific conversations."
PARAMETER temperature 0.7
PARAMETER num_ctx 4096
```

Register and run the model:

```bash
ollama create my-finetuned-model -f Modelfile
ollama run my-finetuned-model
```

For the embedding model, convert with `llama.cpp` and create a separate entry:

```bash
ollama create my-embedding-model -f EmbeddingModelfile
```

#### Step 5: Connect Back to SecureYeoman

**Chat model:** Open **Personality**, edit the personality, and choose `my-finetuned-model` of Ollama as **Default Model** in its Brain section.

**Embedding model:** Set `OLLAMA_EMBED_MODEL=my-embedding-model` for `sy-core`. The model must have 384 dimensions, as `all-MiniLM-L6-v2` has. See the [Ollama Embedding Provider Guide](./ollama-embeddings.md) for the details. For the gateway, set `brain.vector.api.model` in its configuration file.

Your conversations now improve the very models that power future conversations.

### Embedding Training Approaches

| Approach | Use Case | Loss Function | Base Model |
|---|---|---|---|
| Multiple Negatives Ranking | Dense retrieval, semantic search | `MultipleNegativesRankingLoss` | all-MiniLM-L6-v2, GTE, E5 |
| SimCSE (unsupervised) | Pre-training on raw corpus, no labels needed | `MultipleNegativesRankingLoss` with dropout augmentation | any BERT-style model |
| NLI fine-tuning | Entailment-aware similarity | `SoftmaxLoss` | roberta-base |
| PEFT / LoRA | Parameter-efficient chat model tuning | Cross-entropy (SFT) | LLaMA 3, Mistral, Gemma |

For most users, the Multiple Negatives Ranking approach in Step 2 is the best starting point -- it requires no labelled data beyond the conversation pairs themselves.

---

## ML Pipeline Orchestration

The workflow engine of the gateway supports end-to-end ML pipelines -- from data curation through training, evaluation, human review, and model deployment -- using the same DAG engine that powers all other workflows.

Five step types extend the workflow engine. `sy-core` knows none of them; a workflow with such a step fails there.

| Step Type | What it does |
|-----------|-------------|
| `data_curation` | Snapshot conversations to a JSONL dataset file |
| `training_job` | Wait for a distillation or finetune job to complete |
| `evaluation` | Run an eval set through a model, compute metrics |
| `conditional_deploy` | Deploy the model if a metric meets a threshold |
| `human_approval` | Pause until a person approves over the API |

Three built-in templates are stored among the workflows when the gateway starts:
- **distill-and-eval** -- curate, await distillation, evaluate, notify
- **finetune-and-deploy** -- curate, LoRA finetune, evaluate, human approval, deploy
- **dpo-loop** -- curate conversations, await a distillation job, evaluate, deploy if `char_similarity` is at least 0.55

### Step Reference

#### `data_curation`

Reads conversations from storage, applies filters, and writes a ShareGPT JSONL snapshot.

```json
{
  "id": "curate",
  "type": "data_curation",
  "name": "Curate Dataset",
  "config": {
    "outputDir": "{{input.outputDir}}",
    "personalityIds": ["p-abc123"],
    "minTurns": 2,
    "maxConversations": 2000
  },
  "dependsOn": [],
  "onError": "fail"
}
```

**Config options**:
- `outputDir` -- directory to write `dataset_<uuid>.jsonl`. It must lie inside `/tmp/secureyeoman-datasets`, the default; any other path fails the step
- `personalityIds` -- filter to specific personalities (omit for all)
- `minTurns` -- minimum user-turn count per conversation (default: 1)
- `maxConversations` -- cap on conversations to include (default: 5000)
- `fromTs` / `toTs` -- millisecond timestamps for date range filter

**Output** (available as `{{steps.curate.output.*}}`):
```json
{
  "datasetId": "uuid",
  "path": "/tmp/secureyeoman-datasets/dataset_uuid.jsonl",
  "sampleCount": 150,
  "conversationCount": 40,
  "snapshotAt": 1709123456789
}
```

#### `training_job`

Polls a pre-existing distillation or finetune job until it reaches a terminal state.

> **Note**: Distillation jobs must be started via the API before running the pipeline (they require a teacher LLM client). Finetune jobs are auto-started by this step if still `pending`.

```json
{
  "id": "train",
  "type": "training_job",
  "name": "LoRA Finetune",
  "config": {
    "jobType": "finetune",
    "jobId": "{{input.finetuneJobId}}",
    "timeoutMs": 14400000,
    "pollIntervalMs": 60000
  },
  "dependsOn": ["curate"],
  "onError": "fail"
}
```

**Config options**:
- `jobType` -- `"distillation"` or `"finetune"` (default: `"finetune"`)
- `jobId` -- ID of the pre-created job (template-resolved)
- `timeoutMs` -- maximum wait in milliseconds (default: 3600000 = 1h)
- `pollIntervalMs` -- poll frequency in milliseconds (default: 30000 = 30s)

**Output**:
```json
{
  "jobId": "...",
  "jobType": "finetune",
  "status": "complete",
  "adapterPath": "/tmp/secureyeoman-finetune/job-id/adapter",
  "experimentId": "..."
}
```

#### `evaluation`

Runs a held-out eval set through a model endpoint and computes metrics.

```json
{
  "id": "eval",
  "type": "evaluation",
  "name": "Evaluate Model",
  "config": {
    "datasetPath": "{{steps.curate.output.path}}",
    "modelEndpoint": "https://model.example.com/generate",
    "maxSamples": 200
  },
  "dependsOn": ["train"],
  "onError": "continue"
}
```

**Config options**:
- `datasetPath` -- JSONL dataset (ShareGPT format). First `human` turn is the prompt; first `gpt` turn is gold.
- `samples` -- inline array of `{ prompt, gold }` objects (alternative to `datasetPath`)
- `modelEndpoint` -- URL accepting `POST { prompt }` and returning `{ response }` or `{ text }`. `localhost`, `host.docker.internal` and private IP addresses are refused. Ollama's own `/api/generate` does not fit, because it also needs a `model` field
- `maxSamples` -- cap on samples to evaluate (default: 200)

**Output**:
```json
{
  "evalId": "uuid",
  "metrics": {
    "exact_match": 0.42,
    "char_similarity": 0.78,
    "sample_count": 200,
    "tool_name_accuracy": 0,
    "tool_arg_match": 0
  },
  "completedAt": 1709123456789
}
```

#### `conditional_deploy`

Reads a metric from workflow context and deploys if it meets the threshold.

```json
{
  "id": "deploy",
  "type": "conditional_deploy",
  "name": "Deploy if Eval Passes",
  "config": {
    "metricPath": "steps.eval.output.metrics.char_similarity",
    "threshold": 0.7,
    "jobId": "{{input.finetuneJobId}}",
    "ollamaUrl": "http://ollama:11434",
    "personalityId": "{{input.personalityId}}",
    "modelVersion": "{{input.adapterName}}"
  },
  "dependsOn": ["approve"],
  "onError": "continue"
}
```

**Config options**:
- `metricPath` -- dot-path into workflow context (e.g. `steps.eval.output.metrics.char_similarity`)
- `threshold` -- minimum value to trigger deployment
- `jobId` -- finetune job ID (used to call `registerWithOllama`)
- `ollamaUrl` -- Ollama base URL (default: `http://ollama:11434`). `localhost`, `host.docker.internal` and private IP addresses are refused
- `personalityId` -- for lineage tracking
- `modelVersion` -- adapter name or version string for lineage

**Output**:
```json
{
  "deployed": true,
  "metricValue": 0.78,
  "threshold": 0.7,
  "modelVersion": "my-adapter-v1",
  "personalityId": "p-abc123"
}
```

`deployed` says that the threshold was met. If registering the adapter with Ollama fails, the step only writes a warning to the log.

#### `human_approval`

Creates a pending approval request with the eval report, and blocks until someone approves or rejects it over the API.

```json
{
  "id": "approve",
  "type": "human_approval",
  "name": "Human Approval Gate",
  "config": {
    "timeoutMs": 86400000,
    "reportTemplate": "{\"jobId\":\"{{input.finetuneJobId}}\",\"metrics\":{{steps.eval.output.metrics}}}"
  },
  "dependsOn": ["eval"],
  "onError": "fail"
}
```

**Config options**:
- `timeoutMs` -- maximum wait in milliseconds (default: 86400000 = 24h). On timeout the request is marked `timed_out` and the step fails.
- `reportTemplate` -- text with `{{...}}` placeholders that is read as JSON after they are filled in; the result is stored in `report` on the approval request.

**Approving/rejecting**:

The dashboard has no page for these requests. Call the API:

```bash
# Waiting requests
curl "http://127.0.0.1:18789/api/v1/training/approvals?status=pending" \
  -H "Authorization: Bearer <token>"

# Approve
curl -X POST http://127.0.0.1:18789/api/v1/training/approvals/<id>/approve \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{"reason": "metrics look good"}'

# Reject
curl -X POST http://127.0.0.1:18789/api/v1/training/approvals/<id>/reject \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{"reason": "char_similarity too low"}'
```

The step looks for the decision every 15 seconds.

**Output** (on approval):
```json
{ "approved": true, "requestId": "..." }
```

On rejection or timeout the step throws, which aborts the workflow (or triggers `onError` handler).

### Pipeline Lineage

Every ML pipeline run records a lineage chain queryable via:

```bash
# List all pipeline runs
GET /api/v1/training/lineage

# Full chain for a specific run
GET /api/v1/training/lineage/<workflowRunId>
```

Response:
```json
{
  "id": "...",
  "workflowRunId": "run-abc",
  "workflowId": "wf-xyz",
  "dataset": {
    "datasetId": "ds-1",
    "path": "/tmp/...",
    "sampleCount": 150,
    "snapshotAt": 1709123456789
  },
  "trainingJob": {
    "jobId": "job-1",
    "jobType": "finetune",
    "jobStatus": "complete"
  },
  "evaluation": {
    "evalId": "eval-1",
    "metrics": { "char_similarity": 0.78, "exact_match": 0.42, "sample_count": 200 },
    "completedAt": 1709123456789
  },
  "deployment": {
    "modelVersion": "my-adapter-v1",
    "personalityId": "p-abc123",
    "deployedAt": 1709123456789
  },
  "createdAt": 1709123456789,
  "updatedAt": 1709123456789
}
```

This answers: **"which pipeline produced this model?"** and **"what dataset went into this run?"**

### Built-in Templates

They are in the workflow list after the first start of the gateway. All three require workflow inputs:

#### distill-and-eval

```
Input: outputDir, personalityIds, distillationJobId, modelEndpoint, webhookUrl
Steps: curate -> train (distillation) -> eval -> notify (webhook)
```

Start a distillation job first:
```bash
POST /api/v1/training/distillation/jobs
{ "name": "...", "teacherProvider": "anthropic", "teacherModel": "claude-opus-4-6", "outputPath": "distillation.jsonl" }

POST /api/v1/training/distillation/jobs/<id>/run
```

Then trigger the workflow with `distillationJobId = <id>`.

#### finetune-and-deploy

```
Input: outputDir, personalityIds, finetuneJobId, evalDatasetPath, modelEndpoint, ollamaUrl, personalityId, adapterName
Steps: curate -> finetune -> eval -> human_approval -> conditional_deploy
```

Create a finetune job first. It starts at once; the workflow waits for its end:
```bash
POST /api/v1/training/finetune/jobs
{ "name": "...", "baseModel": "llama3:8b", "adapterName": "my-adapter", "datasetPath": "training.jsonl" }
```

#### dpo-loop

```
Input: outputDir, personalityIds, dpoJobId, modelEndpoint, ollamaUrl, personalityId, adapterName, webhookUrl
Steps: curate -> distillation -> eval -> deploy if char_similarity >= 0.55 -> notify
```

`dpoJobId` is the ID of a distillation job. The workflow does not read preference pairs, and it measures `char_similarity`, not a win rate. Its deploy step registers no model with Ollama, because the ID is not that of a fine-tuning job; the log then has a warning.

---

## Advanced Training

This section covers DPO/RLHF alignment training, hyperparameter search, checkpoint management, and multi-GPU setup for the Docker-based training containers. It needs the gateway; `sy-core` answers `501` for new jobs and searches.

**Prerequisites**: an NVIDIA GPU with CUDA support, Docker with the GPU runtime on the machine of the gateway, a `docker` command the gateway may run, and the training image. The repository holds a recipe for the SFT image only:

```bash
docker build -f Dockerfile.unsloth-trainer -t ghcr.io/secureyeoman/unsloth-trainer:latest .
```

For `dpo`, `rlhf` and `reward` the gateway starts `ghcr.io/secureyeoman/dpo-trainer:latest`, `rlhf-trainer` and `reward-trainer`. You have to build these images yourself; the training scripts for them are `train_dpo.py`, `train_rlhf.py` and `train_reward.py` in `scripts/`.

**What the container sees**: the job directory `/tmp/secureyeoman-finetune/<jobId>`, mounted at `/workspace`, with the settings in `config.json`; and what `datasetPath`, `rewardModelPath` and `resumeFromCheckpoint` name, mounted read-only below `/inputs`. A relative path starts at the [training directory](#environment-variables) of the gateway. Only files and directories in there, in `/tmp/secureyeoman-datasets` or in the directories of earlier jobs are mounted. Any other name is passed on as you wrote it, for data that is part of the image or that the training script loads from a hub.

If the gateway itself runs in a container, the Docker it uses must find these directories under the same paths.

A job is `running` while Docker still downloads the image, so build or download it before the first job.

### DPO Training

Direct Preference Optimization trains a model to prefer chosen responses over rejected ones without a separate reward model.

#### 1. Prepare Preference Data

Export preference pairs via the API:

```
POST /api/v1/training/preferences/export
{
  "personalityId": "p-abc123"
}
```

Both fields, `personalityId` and `source`, are optional. Each line of the answer contains `prompt`, `chosen`, and `rejected`. `POST /api/v1/training/preference-pairs/export-file` with a `path`, such as `preferences.jsonl`, writes the same lines to a file in the [training directory](#environment-variables), where the job below looks for it. The gateway refuses a `path` outside of it.

#### 2. Create DPO Job

```
POST /api/v1/training/finetune/jobs
{
  "name": "my-dpo-run",
  "trainingMethod": "dpo",
  "baseModel": "llama3:8b",
  "adapterName": "my-dpo-adapter",
  "datasetPath": "preferences.jsonl",
  "loraRank": 16,
  "loraAlpha": 32,
  "epochs": 3,
  "batchSize": 4
}
```

`name`, `baseModel`, `adapterName` and `datasetPath` are required. The job starts at once; if it cannot, for example because there is no `docker` command, the answer has a `startError` and the job the status `failed`. A job whose container ends with an error is `failed` too, with the end of its output in `errorMessage`. Without the training libraries, the scripts for DPO, RLHF and reward models only write a placeholder and report success, so check the adapter in the job directory. Further fields: `vramBudgetGb` (default 12), `learningRate`, `warmupSteps`, `checkpointSteps`, `numGpus`, `image` (SFT only), `parentJobId` and `backend`: `local` (default) or `ifran`, which gives the job to a connected Ifran server.

#### 3. Monitor

```
GET /api/v1/training/finetune/jobs/{jobId}/logs
```

The output of the container arrives as server-sent events, one `{"log": "..."}` per line. It is there only while the container runs. Afterwards the whole output is in `/tmp/secureyeoman-finetune/<jobId>.log`.

### RLHF Training

RLHF requires two stages: first train a reward model on preference data, then run PPO against that reward model.

#### Stage 1: Train Reward Model

```
POST /api/v1/training/finetune/jobs
{
  "name": "reward-stage",
  "trainingMethod": "reward",
  "baseModel": "llama3:8b",
  "adapterName": "my-reward-model",
  "datasetPath": "preferences.jsonl",
  "epochs": 2
}
```

#### Stage 2: Run PPO

```
POST /api/v1/training/finetune/jobs
{
  "name": "ppo-stage",
  "trainingMethod": "rlhf",
  "baseModel": "llama3:8b",
  "adapterName": "my-rlhf-adapter",
  "datasetPath": "prompts.jsonl",
  "rewardModelPath": "/tmp/secureyeoman-finetune/<jobId of the reward model>/adapter"
}
```

There are no fields for the PPO epochs, the KL coefficient or the mini-batch size.

### Hyperparameter Search

#### Define Search Space

```
POST /api/v1/training/hyperparam/searches
{
  "name": "lora-search",
  "searchStrategy": "random",
  "maxTrials": 10,
  "baseConfig": {
    "baseModel": "llama3:8b",
    "datasetPath": "training.jsonl",
    "epochs": 3
  },
  "paramSpace": {
    "loraRank": [8, 16, 32, 64],
    "loraAlpha": [16, 32, 64],
    "learningRate": [0.00001, 0.0001, 0.0005],
    "batchSize": [2, 4, 8]
  }
}
```

Every parameter is a list of values; ranges are not supported. The `grid` strategy takes the combinations in order, up to `maxTrials` (default 10). The `random` strategy draws `maxTrials` configurations. The trials are SFT jobs.

Start the search:

```
POST /api/v1/training/hyperparam/searches/{searchId}/start
```

All trials start at the same time.

#### View Results

```
GET /api/v1/training/hyperparam/searches/{searchId}
```

Returns the search. When all its jobs have ended, `status` is `completed` and `bestJobId` names the finished job whose experiment has the lowest `eval_loss`. `DELETE` on the same path cancels a search.

### Checkpoint Management

#### Configuration

With `checkpointSteps` in a job, the training saves a checkpoint each so many steps, as `adapter/checkpoint-<step>` in the job directory. Without it, an SFT job saves none; DPO and reward jobs save one each 500 steps. RLHF jobs save none in either case. Images that you built before need the new training scripts for this.

#### List Checkpoints

```
GET /api/v1/training/finetune/jobs/{jobId}/checkpoints
```

Returns an array of `{ id, finetuneJobId, step, path, loss, metadata, createdAt }`. The gateway does not look for checkpoints of its own accord, so the list stays empty.

#### Resume from Checkpoint

```
POST /api/v1/training/finetune/jobs/{jobId}/resume
{
  "checkpointPath": "/tmp/secureyeoman-finetune/<jobId>/adapter/checkpoint-1500"
}
```

Creates and starts a new job with the settings of the old one, named `<name>-resumed`, and passes the path on as `resume_from_checkpoint`.

### Multi-GPU Setup

Specify the number of GPUs in the job config:

```json
{
  "name": "two-gpus",
  "numGpus": 2,
  "baseModel": "llama3:8b",
  "adapterName": "my-adapter",
  "datasetPath": "training.jsonl"
}
```

With more than one, the container gets the first `numGpus` devices (`--gpus "device=0,1"`); with one, it sees all GPUs (`--gpus all`). The number is not passed to the training script.

The command line has no commands for fine-tuning or hyperparameter searches; use the API or the dashboard.

---

## API Reference

### Training Export

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/v1/training/export` | Stream a JSONL/text dataset |
| `GET` | `/api/v1/training/stats` | Dataset size counts |

**POST /api/v1/training/export** request body:

| Field | Type | Required | Description |
|---|---|---|---|
| `format` | `"sharegpt" \| "instruction" \| "raw" \| "computer_use"` | No | Default: `sharegpt` |
| `limit` | `number` | No | Max 100,000. Default: 10,000 |
| `from` | `number` | No | Start timestamp in milliseconds |
| `to` | `number` | No | End timestamp in milliseconds |
| `personalityIds` | `string[]` | No | Filter by personality UUIDs |

**Response:** `200 OK` with `Content-Type: application/x-ndjson` (or `text/plain` for `raw`), streamed line by line.

**GET /api/v1/training/stats** response:

```json
{
  "conversations": 1842,
  "memories": 9341,
  "knowledge": 523
}
```

### Quality Scoring

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/v1/training/quality/score` | Trigger manual quality scoring |
| `GET` | `/api/v1/training/quality` | List quality scores (add `?limit=`) |

### Live Stream

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/training/stream` | SSE stream of training events (gateway only) |

### Computer Use Episodes

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/v1/training/computer-use/episodes` | Record an episode |
| `GET` | `/api/v1/training/computer-use/episodes` | List episodes (add `?skillName=&limit=`) |
| `GET` | `/api/v1/training/computer-use/stats` | Skill breakdown stats |
| `DELETE` | `/api/v1/training/computer-use/episodes/:id` | Delete an episode |

### Approval Requests

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/training/approvals` | List all (add `?status=pending` or `?runId=`) |
| `GET` | `/api/v1/training/approvals/:id` | Get specific request |
| `POST` | `/api/v1/training/approvals/:id/approve` | Approve (body: `{ reason? }`) |
| `POST` | `/api/v1/training/approvals/:id/reject` | Reject (body: `{ reason? }`) |

### Pipeline Lineage

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/training/lineage` | List recent pipeline runs |
| `GET` | `/api/v1/training/lineage/:runId` | Lineage for a specific workflow run |

---

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `SECUREYEOMAN_TRAINING_DIR` | `training` in the data directory | Where the gateway writes the output of distillation jobs, curated datasets and exported preference pairs, and where fine-tuning jobs look for their data |

Jobs, scores and results are in the PostgreSQL database of the server. The gateway keeps the files of fine-tuning jobs and online updates below `/tmp/secureyeoman-finetune` and `/tmp/secureyeoman-online-update`.
