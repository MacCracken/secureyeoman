# Workflows

Workflows let you wire together agent tasks, swarms, webhooks, transforms, and ML pipeline operations into repeatable, DAG-based automation pipelines. A workflow is a directed acyclic graph (DAG) of **steps**: each step names the steps it depends on, and can have a condition and a retry policy.

Most step types work only on the TypeScript gateway. `sy-core` runs the types `agent`, `condition`, `transform` and `delay`. A step of any other type fails there with `step type '...' is not supported by this server yet`.

**Automation** appears in the dashboard when **Workflow Orchestration** is on in **Administration → Security**. Agent steps also need **Sub-Agent Delegation** there.

---

## Concepts

| Term | Description |
|------|-------------|
| **Definition** | The static blueprint: steps, edges, triggers, and settings |
| **Run** | A single execution of a definition with a specific input |
| **Step** | One node in the DAG — an agent call, swarm, webhook, transform, etc. |
| **Dependency** | `dependsOn` of a step lists the steps that come before it. This alone decides the order; `edges` are the lines that the builder draws |
| **Autonomy Level** | A label from `L1` to `L5`, default `L2`. See [Autonomy Levels](#autonomy-levels) |

---

## Step Types

| Type | What it does | `sy-core` |
|------|-------------|---|
| `agent` | Delegates a task to a sub-agent profile (e.g. `researcher`, `coder`) | Yes |
| `condition` | Evaluates an expression; output is `true`/`false`. On the gateway it can choose which step follows. See [Conditions](#conditions) | Yes |
| `transform` | Renders the template in `outputTemplate` | Yes |
| `delay` | Pauses for a duration | Yes |
| `swarm` | Runs a swarm template against a task | No |
| `council` | Runs a council template on a topic | No |
| `webhook` | Sends an HTTP request to an external URL | No |
| `subworkflow` | Executes another workflow definition inline, up to 10 levels deep | No |
| `data_curation` | Snapshots conversation data for ML training | No |
| `training_job` | Awaits a distillation or fine-tune job to complete | No |
| `evaluation` | Runs an eval suite against a model endpoint | No |
| `conditional_deploy` | Registers the model of a fine-tune job with Ollama if a metric threshold is met. See the notes on the [built-in templates](#built-in-templates) | No |
| `human_approval` | Pauses the workflow until a human approves or rejects | No |
| `tool` / `mcp` | Calls an MCP tool | No |
| `resource` | Saves a text to the memory or the knowledge base | No |
| `ci_trigger` / `ci_wait` | Starts a job on GitHub Actions or GitLab / waits until it has ended. See [CI/CD Integration](../integrations/cicd-integration.md#ci_trigger) | No |
| `loop` | Repeats steps N times or until a condition is true | No |
| `parallel_map` | Fills in a template for each item of a list | No |
| `code_execution` | Runs Node.js, Python or shell code | No |
| `notification` | Sends a message to a webhook | No |
| `data_validation` | Validates data against a schema | No |

These types can be saved, but do nothing useful on the gateway either:

| Type | What happens |
|------|--------------|
| `a2a_delegate` | Always fails: no SecureYeoman server carries out the tasks of another one. Use a `webhook` step to call a service of your own |
| `diagram_generation`, `document_analysis` | Return their settings and the rendered text, no diagram and no analysis |
| `cache_lookup` | Looks for a step called `cache_<key>` in the same run. Nothing is remembered from one run to the next |
| `agnostic_crew`, `agnostic_crew_wait` | Always fail: the gateway has no setting for the address of an Agnostic platform |

---

## Built-in Templates

The TypeScript gateway adds 29 workflow definitions at startup. `sy-core` adds none; it shows those that a gateway put into the same database, and those from a [community sync](skills-marketplace.md#syncing-the-community-repository).

These run as they are:

| Workflow | Steps | Input |
|---|---|---|
| `research-report-pipeline` | Researcher → analyst → report as Markdown | `topic` |
| `parallel-intelligence-gather` | Three researchers at the same time → analyst | `topic` |
| `daily-trading-setup` | Three analyst steps → trading plan | `instruments`, `date` |
| `trade-analysis-journal` | Three analyst steps → report | `tradeData`, `period` |
| `multi-timeframe-analysis` | Four analyst steps → report | `instrument` |
| `risk-position-sizing` | Three analyst steps → report | `accountSize`, `riskPercent`, `instrument`, `entryPrice`, `stopLoss`, `target`, `tickValue`, `contractSize`, `winRate`, `avgWinLossRatio`, `atr`, `existingPositions` |
| `code-review-webhook` | Swarm `code-review` → verdict of an analyst → webhook with `passed` or `failed` | `code`, `prTitle`, `webhookUrl` |
| `pr-ci-triage` | Start a GitHub Actions job → wait up to 30 minutes → if it did not succeed, diagnosis by an analyst → webhook. Needs `GITHUB_TOKEN` in the environment of the gateway | `owner`, `repo`, `ref`, `workflowId`, `webhookUrl` |
| `daily-pr-digest` | List the open pull requests with the MCP tool `github_list_prs` → summary → webhook | `owner`, `repo`, `webhookUrl` |
| `scheduled-data-pipeline` | Run a Node.js script → save its output to the knowledge base → pause. Needs [code execution](#code_execution). It runs the script each time, also when the same data was processed before | `pipelineName`, `date`, `transformScript`, `cooldownMs` |
| `financial-analysis-pipeline` | Researcher → analyst → report. It draws no charts | `symbol` |
| `distill-and-eval` | Curate dataset → await distillation job → evaluate → webhook | `outputDir`, `personalityIds`, `distillationJobId`, `modelEndpoint`, `webhookUrl` |
| `finetune-and-deploy` (L3) | Curate → LoRA fine-tune → evaluate → human approval → deploy to Ollama | `outputDir`, `personalityIds`, `finetuneJobId`, `evalDatasetPath`, `modelEndpoint`, `ollamaUrl`, `personalityId`, `adapterName` |
| `dpo-loop` | Curate conversations → await distillation job → evaluate → webhook. It deploys nothing: the deploy step only knows fine-tune jobs, but the webhook says `"promoted":true` when the score is at least 0.55 | `outputDir`, `personalityIds`, `dpoJobId`, `modelEndpoint`, `ollamaUrl`, `personalityId`, `adapterName`, `webhookUrl` |

Several definitions end with a step that saves the result to the memory or the knowledge base. If saving fails, the run still completes; the result is in the run as well. The training jobs have to exist before the run starts. `outputDir` must be inside `/tmp/secureyeoman-datasets`, and `personalityIds` takes the ID of one personality.

`modelEndpoint` gets `{ "prompt": "..." }` with `POST` and must answer with JSON that has the text in `response` or `text`. `modelEndpoint` and `ollamaUrl` must not be `localhost` or a private IP address; host names such as `http://ollama:11434` are accepted. The deploy step calls the program `ollama`, which has to be installed on the server. If that fails, the step still reports `deployed: true`; the reason is in the log.

These need an agent profile that does not exist at first. Create it in **Agents → Swarm → Profiles**, otherwise the agent step fails:

| Workflow | Profile |
|---|---|
| `stride-threat-analysis`, `athi-scenario-generation` (L3) | `security-analyst` |
| `security-architecture-review`, `sra-posture-assessment`, `threat-model-with-dfd` (all L3) | `security-architect` |
| `build-failure-triage`, `architecture-diagram-pipeline`, `dev-env-provision` | `default` |

- `build-failure-triage` starts by itself when a CI webhook reports the event `build.failed`. Its agent then does not get the repository and the log address, because it looks for them in other fields than the webhook fills.
- `architecture-diagram-pipeline` and `threat-model-with-dfd` write the texts but draw no diagram.
- `dev-env-provision` also needs the Docker tools of the MCP service (`MCP_EXPOSE_DOCKER`). Without the profile, its webhook says `ready` although no test data was added.

The others do not do what their description says:

- `pdf-intake-pipeline` fails at its first step, which wants to save a document. The step can only save to the memory and the knowledge base.
- `iterative-research` researches once instead of repeating, and saves no report. The text is in the output of the step `research-iteration`.
- `fan-out-analysis` and `distributed-task` call no agent and no other server, and send no message.
- `rasa-batch-image-processing`, `rasa-screenshot-annotation` and `rasa-thumbnail-generation` need an MCP server with the tools `rasa_batch_export`, `rasa_open_image`, `rasa_edit_layer` and `rasa_export`. The MCP service of SecureYeoman does not have them.

---

## Step Type Reference

The settings below go into the `config` of a step. Except for `delay`, these types work only on the gateway.

### `loop`

Repeat one or more steps N times or until a condition evaluates true.

```json
{
  "id": "refine",
  "type": "loop",
  "config": {
    "maxIterations": 3,
    "stepIds": ["draft"],
    "stepConfigs": {
      "draft": {
        "type": "agent",
        "profile": "researcher",
        "taskTemplate": "Attempt {{steps.refine_iteration.output.iteration}}: write about {{input.topic}}"
      }
    }
  }
}
```

- `maxIterations` — Hard cap to prevent infinite loops (default: 100).
- `stepIds` — Names of the steps to execute in each iteration, in order.
- `stepConfigs` — For each name, the settings of that step and its `type` (default: `transform`). Steps elsewhere in the workflow cannot be repeated.
- `conditionExpression` — Checked before each iteration except the first. The loop stops when it is true.
- The output of a repeated step is `steps.<name>_loop_<number>.output`, counted from 0. The number of the current iteration is `steps.<loop id>_iteration.output.iteration`, counted from 1.
- Output: `{ iterations, lastOutput }`.

### `parallel_map`

Fill in the same template for each item of a list and collect the texts. It calls no agent.

```json
{
  "type": "parallel_map",
  "config": {
    "inputListPath": "input.urls",
    "taskTemplate": "Item {{input.index}}: {{input.item}}"
  }
}
```

- `inputListPath` — Dot-path to an array in the workflow context (default: `input.items`; or e.g. `steps.gather.output.items`).
- `taskTemplate` — Template for each item. `{{input.item}}` is the current element, `{{input.index}}` is the position, counted from 0. Set it: the default gives empty texts.
- `maxConcurrency` — Items per batch (default: 5).
- Output: `{ results, count }`, with the results in input order.

### `tool` and `mcp`

Call a tool of the MCP service or of a connected MCP server. Both types do the same.

```json
{
  "type": "tool",
  "config": {
    "toolName": "github_list_prs",
    "toolArgs": { "owner": "{{input.owner}}", "repo": "{{input.repo}}", "state": "open" }
  }
}
```

- `toolName` — Name of the tool. It has to be switched on. If a personality started the workflow, its own MCP switches apply too.
- `toolArgs` — Arguments of the tool; texts in them are templates. A text that is a single placeholder, such as `"{{input.paths}}"`, keeps the type of the value: a list stays a list.
- Output: the answer of the tool. If it is JSON, later steps can use its fields. The step fails if the tool reports an error.

### `resource`

Save a text to the memory or the knowledge base.

```json
{
  "type": "resource",
  "config": {
    "resourceType": "knowledge",
    "dataTemplate": "{\"title\": \"Report on {{input.topic}}\", \"content\": \"{{steps.report.output}}\"}"
  }
}
```

- `resourceType` — `memory` (default) or `knowledge`.
- `dataTemplate` — The text as a template, or JSON with `title` and `content`. Without a title, a knowledge entry gets the name of the step.
- Output: `{ resourceType, id, data }`.

### `code_execution`

Run code within a workflow.

```json
{
  "type": "code_execution",
  "config": {
    "runtime": "node",
    "codeTemplate": "console.log({{input.numbers}}.reduce((a, b) => a + b, 0))",
    "timeoutMs": 10000
  }
}
```

- `runtime` — `node` (default), `python` or `shell`. It must be in `execution.allowedRuntimes`, which contains only `node` by default.
- `code` or `codeTemplate` — The code, or a template that renders to code. At most 100,000 characters.
- `timeoutMs` — Execution timeout (default: 30000).
- Output: `{ stdout, stderr, exitCode }`. Write the result to the standard output. The step counts as completed even when the exit code is not 0.

The step needs `execution.enabled: true` in the configuration and **Code Execution** in **Administration → Security**; otherwise it fails. Unless `execution.approvalPolicy` is `none`, the code also needs an approval: the step fails and names the ID of the request. Approve it with `secureyeoman execute approve <id>`, then run the workflow again. See [Approval Policies](../security/security-model.md#approval-policies).

**The code is not sandboxed.** It runs as a process of the server with the rights of the server, but without its API keys. Do not put text from outside into `codeTemplate`.

### `delay`

Pause execution. Works on both servers.

```json
{
  "type": "delay",
  "config": {
    "durationMs": 60000
  }
}
```

- `durationMs` — Pause duration in milliseconds. Capped at 1 hour (3600000).
- `untilTimestamp` — Instead of a duration, the time to wait until, in milliseconds since 1970. The cap of 1 hour applies too. Gateway only.

### `notification`

Send a message to a webhook.

```json
{
  "type": "notification",
  "config": {
    "channel": "webhook",
    "url": "{{input.webhookUrl}}",
    "messageTemplate": "Analysis finished: {{steps.analyze.output}}",
    "recipients": ["ops-team"]
  }
}
```

- `channel` — `webhook` (HTTP POST, default). Nothing is sent for any other channel.
- `url` — Webhook URL (a template). Private and internal addresses are refused.
- `messageTemplate` — Message template.
- `recipients` — Optional list that is sent along.
- The webhook receives `{ message, recipients, source: "secureyeoman-workflow" }`.

### `data_validation`

Validate data against a small part of JSON Schema: `type`, `required`, `properties` and `items`. Other keywords, such as `minimum`, are ignored.

```json
{
  "type": "data_validation",
  "config": {
    "schema": {
      "type": "object",
      "required": ["name", "score"],
      "properties": {
        "name": { "type": "string" },
        "score": { "type": "number" }
      }
    },
    "dataPath": "steps.extract.output",
    "onFailure": "fail"
  }
}
```

- `schema` — Schema to validate against (required).
- `dataPath` — Dot-path to the data to validate (e.g. `steps.extract.output`, `input.payload`). Default: the output of the last step in `dependsOn`. The answer of an agent is a text, not an object, even if it contains JSON.
- `onFailure` — `fail` (the step fails, default) or `warn` (the step is completed with `valid: false`).
- Output: `{ valid, errors }`.

---

## Creating a Workflow

### Dashboard

1. Go to **Automation → Workflows**
2. Click **New Workflow**
3. Add steps by clicking their type on the left
4. Connect steps by drawing lines from one to the next
5. Click a step to set its name, its config as JSON, and what happens on an error
6. Enter a name and click **Save**

Triggers, conditions of a step, retry policies and `triggerMode` cannot be set in the builder. Set them through the API; the builder keeps them when it saves. **History** shows earlier versions of a saved workflow.

### API

```bash
curl -X POST https://your-instance/api/v1/workflows \
  -H "Authorization: Bearer <jwt>" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "daily-briefing",
    "description": "Generates a daily briefing and posts it to Slack",
    "steps": [
      {
        "id": "gather",
        "type": "agent",
        "name": "Research",
        "config": {
          "profile": "researcher",
          "taskTemplate": "Summarise the key events of the past 24 hours on: {{input.topics}}"
        },
        "dependsOn": [],
        "onError": "fail"
      },
      {
        "id": "post",
        "type": "webhook",
        "name": "Post to Slack",
        "config": {
          "url": "{{input.slackWebhookUrl}}",
          "method": "POST",
          "bodyTemplate": "{\"text\": \"{{steps.gather.output}}\"}"
        },
        "dependsOn": ["gather"],
        "onError": "continue"
      }
    ],
    "edges": [
      { "source": "gather", "target": "post" }
    ],
    "isEnabled": true
  }'
```

Returns `{ definition }` (201). Step ids consist of letters, digits, `_` and `-`. A workflow name can exist only once.

A gateway refuses private and internal addresses in `url` of a `webhook` step. The step also takes `headersTemplate`, a template that renders to a JSON object, and returns `{ status, body }`. An answer like 404 or 500 does not make it fail.

---

## Template Variables (Mustache-style)

Steps can reference workflow input and previous step outputs using `{{...}}` syntax:

| Expression | Resolves to |
|-----------|-------------|
| `{{input.topic}}` | The `topic` field from the run's input object |
| `{{steps.researcher.output}}` | The full output of the step with id `researcher` |
| `{{steps.eval.output.metrics.char_similarity}}` | A nested field from a step's output |

What cannot be found becomes an empty text. Values are inserted as they are. Only in the `bodyTemplate` of a `webhook` step and the `dataTemplate` of a `resource` step can they contain any character, as long as the template is valid JSON with the placeholders inside quotes.

---

## Conditions

Any step can have a `condition`. The step runs only when it is true; otherwise it is skipped:

```json
{
  "id": "publish",
  "type": "transform",
  "dependsOn": ["review"],
  "condition": "steps.review.status == 'completed' && input.publish == true",
  "config": { "outputTemplate": "{{steps.review.output}}" }
}
```

- Values: `steps.<id>.output`, `steps.<id>.status` (`completed`, `failed` or `skipped`), `input.<field>`, texts in single quotes, numbers, `true`, `false`.
- Operators: `==`, `!=`, `>`, `>=`, `<`, `<=`, `&&`, `||`. `sy-core` also knows `!` and parentheses. The gateway knows them only in expressions that contain `<` or `>`, and there step ids must not contain a `-`.
- Functions such as `includes()` cannot be called. An expression that cannot be evaluated counts as false.
- At most 1,000 characters.

A `condition` step evaluates `config.expression` and has `true` or `false` as its output. On the gateway it can also choose what follows: put the ID of the step for each result into `config.trueBranchStepId` and `config.falseBranchStepId`. The step that is not chosen is skipped, and so are the steps that only depend on it.

On `sy-core` a `condition` step does not choose. Give each of the following steps a condition of its own there, for example `steps.check.output == true` and `steps.check.output == false`.

---

## Error Handling

Each step has an `onError` policy:

| Policy | Behaviour |
|--------|-----------|
| `fail` | Abort the entire workflow run (default) |
| `continue` | Mark step as failed, continue to dependent steps |
| `skip` | Gateway: mark step as skipped and continue. `sy-core`: same as `continue` |
| `fallback` | Mark step as failed, immediately execute `fallbackStepId` |

On `sy-core` the fallback step runs only when a step falls back to it. On the gateway it also runs at its normal place in the workflow; give it a condition such as `steps.<id>.status == 'failed'`.

---

## Retry Policy

```json
{
  "retryPolicy": {
    "maxAttempts": 3,
    "backoffMs": 2000
  }
}
```

Each attempt waits `backoffMs × attemptNumber` before retrying. The default for `backoffMs` is 1000. `sy-core` allows 10 attempts at most.

---

## Triggering a Run

### Dashboard

Click **Run** in the row of a workflow. The dashboard starts it without input, so use the API for workflows that need input.

### API

```bash
# Start a run
curl -X POST https://your-instance/api/v1/workflows/<id>/run \
  -H "Authorization: Bearer <jwt>" \
  -H "Content-Type: application/json" \
  -d '{ "input": { "topics": "AI safety", "slackWebhookUrl": "https://hooks.slack.com/..." } }'

# Returns 202 with { run }
```

Poll for completion:

```bash
curl -H "Authorization: Bearer <jwt>" \
  https://your-instance/api/v1/workflows/runs/<runId>
```

The answer `{ run }` also has the runs of the single steps in `stepRuns`.

Run statuses: `pending` → `running` → `completed` | `failed` | `cancelled`.

### Automatically

On the gateway, a workflow with the trigger `{ "type": "event", "config": { "event": "..." } }` starts when a [CI webhook](../integrations/cicd-integration.md) reports that event. Its input is then `{ ciEvent }`.

A trigger of the type `schedule` starts it at fixed times:

```json
{
  "triggers": [
    {
      "type": "schedule",
      "config": { "cron": "0 9 * * 1-5", "input": { "topics": "AI safety" } }
    }
  ]
}
```

- `cron` has the five fields minute, hour, day of the month, month and day of the week, as numbers. The time is that of the server.
- The input is `config.input`, with `date` and `scheduledAt` added.
- The run has the rights of whoever saved the workflow last. If they may not start it any more, it appears as a failed run with the reason.
- **Workflow Orchestration** has to be on. Times that pass while no gateway runs are not made up for.
- The built-in workflows `daily-pr-digest` and `scheduled-data-pipeline` have a schedule, but nobody they could run for. They start by themselves only after you have saved them, with the input they need in `config.input`.

Triggers of the types `webhook` and `skill` can be saved, but nothing starts them. `sy-core` starts no workflow by itself.

---

## Cancelling a Run

```bash
curl -X DELETE -H "Authorization: Bearer <jwt>" \
  https://your-instance/api/v1/workflows/runs/<runId>
```

The run stops, and with it the agents, swarms and programs that it started.

---

## Autonomy Levels

The level describes how much a human is involved. It is used in the [autonomy audit](../security/ai-governance.md) and has no effect on the run: a workflow of level `L3` without a `human_approval` step runs through without asking.

| Level | Description |
|-------|-------------|
| `L2` | Human-on-the-loop — the workflow runs automatically and is reviewed after the fact (default) |
| `L3` | Human-in-the-loop — add a `human_approval` step so that it waits for a human |

`sy-core` takes the level when a workflow is created. The gateway always creates it with `L2`; change it with `PUT`. Raising the level returns a `warnings` array in the `PUT` response to draw attention to the change.

---

## Human Approval Gate

A `human_approval` step pauses the workflow and creates a pending approval request (gateway only). The dashboard does not show these requests; use the API:

```bash
# List pending approval requests
curl -H "Authorization: Bearer <jwt>" \
  "https://your-instance/api/v1/training/approvals?status=pending"

# Approve
curl -X POST https://your-instance/api/v1/training/approvals/<requestId>/approve \
  -H "Authorization: Bearer <jwt>"

# Reject, with an optional reason
curl -X POST https://your-instance/api/v1/training/approvals/<requestId>/reject \
  -H "Authorization: Bearer <jwt>" \
  -H "Content-Type: application/json" \
  -d '{ "reason": "Metrics too low" }'
```

`config.reportTemplate` is the report that the request shows. If the request is rejected, or no decision is made within `config.timeoutMs` (default 24 hours), the step fails.

---

## Output Schema Validation

On the gateway, each step can declare an `outputSchema` in its `config`, with the keywords that [`data_validation`](#data_validation) knows. If the step's output does not conform, a warning is written to the log and the audit log, and the workflow continues. `sy-core` does not check it.

The answer of an agent is a text. A schema of the type `object` therefore never fits an `agent` step.

```json
{
  "type": "webhook",
  "config": {
    "url": "https://api.example.com/score",
    "outputSchema": {
      "type": "object",
      "properties": {
        "status": { "type": "number" },
        "body": { "type": "string" }
      },
      "required": ["status"]
    }
  }
}
```

---

## API Reference

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/workflows` | List workflow definitions |
| `POST` | `/api/v1/workflows` | Create workflow definition |
| `GET` | `/api/v1/workflows/:id` | Get definition |
| `PUT` | `/api/v1/workflows/:id` | Update definition |
| `DELETE` | `/api/v1/workflows/:id` | Delete definition |
| `POST` | `/api/v1/workflows/:id/run` | Trigger a run |
| `GET` | `/api/v1/workflows/:id/runs` | List runs for a definition |
| `GET` | `/api/v1/workflows/runs/:runId` | Get run status + output |
| `DELETE` | `/api/v1/workflows/runs/:runId` | Cancel a running workflow |
| `GET` | `/api/v1/workflows/:id/export` | Export a definition as JSON |
| `POST` | `/api/v1/workflows/import` | Import an exported definition, see [Sharing Workflows](skills-marketplace.md#sharing-workflows) |
| `GET` | `/api/v1/workflows/:id/versions` | List earlier versions |
| `POST` | `/api/v1/workflows/:id/versions/tag` | Tag the current version as a release |
| `POST` | `/api/v1/workflows/:id/versions/:versionId/rollback` | Go back to an earlier version |
| `GET` | `/api/v1/workflows/:id/drift` | Compare with the last tagged release |

---

## OR-Trigger Dependencies with `triggerMode: 'any'`

Every step waits until **all** of its `dependsOn` steps are done, also those that failed or were skipped. With `triggerMode: 'any'`, the step is skipped if none of them completed:

```json
{
  "id": "process",
  "type": "agent",
  "dependsOn": ["fetch-primary", "fetch-fallback"],
  "triggerMode": "any",
  "config": {
    "profile": "analyst",
    "taskTemplate": "Analyze: {{steps.fetch-primary.output}}{{steps.fetch-fallback.output}}"
  }
}
```

**Behavior**:
- The step still waits for all dependencies. It does not start as soon as the first one completes.
- If **all** upstream deps fail or are skipped, the `any`-step is also skipped (not run with empty inputs).
- `triggerMode: 'all'` is the default. Such a step runs even if a dependency failed with `onError: 'continue'`. Use a condition to prevent that.

---

## Strict Schema Enforcement with `outputSchemaMode: 'strict'`

On the gateway, steps that declare `outputSchema` in their `config` can opt into strict enforcement:

```json
{
  "id": "score",
  "type": "webhook",
  "name": "Get score",
  "config": {
    "url": "https://api.example.com/score",
    "outputSchema": {
      "type": "object",
      "required": ["status"],
      "properties": { "status": { "type": "number" } }
    },
    "outputSchemaMode": "strict"
  }
}
```

| Mode | Behavior on schema violation |
|------|------------------------------|
| `audit` (default) | Log a warning; step continues |
| `strict` | Step **fails**; `onError` policy applies as normal |

`strict` + `onError: 'continue'` is a useful combination: the workflow continues but the schema violation is recorded as a step failure.

---

## Security Considerations

- Workflow definitions are stored as JSON — step `config` fields can contain secrets (webhook URLs, API keys). The input of a run is stored too, so passing a secret as `{{input.secretVar}}` keeps it out of the definition and its exports, but not out of the database.
- Conditions are not JavaScript. They can only compare values from `steps` and `input`.
- `code_execution` steps run without a sandbox, see [above](#code_execution).
- `agent` steps with `deterministic: true` and a `command` run this command directly on the gateway, without a model. Allowed are `echo`, `date`, `curl`, `jq`, `python3` and `node`. The rules of [`code_execution`](#code_execution) for the runtime `shell` apply. If the command may not run or fails, the agent does the step instead.
- `webhook` steps make outbound HTTP requests from the server. Private and internal addresses are refused when they are given as an IP address or as `localhost`; host names are not looked up.
