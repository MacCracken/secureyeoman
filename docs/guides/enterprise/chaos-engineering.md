# Chaos Engineering

Chaos experiments describe faults (latency, errors, timeouts, dependency failures, etc.) for chosen parts of the system, to observe how it responds to them.

**No server can run an experiment today.**

- `sy-core`, the Rust server, stores experiments and shows the results of past runs. It has nothing that injects faults: running or scheduling an experiment is answered with 501, and aborting with 404.
- The TypeScript gateway has no chaos endpoints.

There is no page for experiments in the dashboard. The `security.chaos` section of the configuration has no effect on either server.

What follows describes the experiments you can store on `sy-core`.

## Fault Types

| Type                   | Description                        | Key Config                                                                                       |
| ---------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------ |
| `latency`              | Adds artificial delay              | `minMs`, `maxMs`, `distribution` (uniform/normal/exponential)                                    |
| `error`                | Returns an error response          | `errorCode`, `errorMessage`                                                                      |
| `timeout`              | Simulates a timeout                | `timeoutMs`                                                                                      |
| `resource_exhaustion`  | Simulates resource pressure        | `resource`, `pressure` (0-1), `durationMs`                                                       |
| `dependency_failure`   | Simulates a dependency going down  | `dependencyName`, `failureMode` (unavailable/partial/intermittent), `recoveryAfterMs` (optional) |
| `data_corruption`      | Simulates corrupted data           | `corruptionType` (truncate/scramble/empty/invalid_encoding)                                      |
| `circuit_breaker_trip` | Forces a circuit breaker open      | `breakerName`, `holdOpenMs`                                                                      |
| `rate_limit`           | Applies artificial rate limiting   | `maxRequestsPerSec`                                                                              |

`sy-core` checks the fault type but not its other fields.

## Target Types

| Target            | Description                                    |
| ----------------- | ---------------------------------------------- |
| `workflow_step`   | A specific step in a workflow                  |
| `ai_provider`     | An AI model provider (OpenAI, Anthropic, etc.) |
| `integration`     | An external integration (GitHub, Slack, etc.)  |
| `brain_storage`   | Brain/memory storage layer                     |
| `external_api`    | Any external API dependency                    |
| `circuit_breaker` | A named circuit breaker                        |
| `message_router`  | The message routing layer                      |

## Storing an Experiment

```bash
curl -X POST http://localhost:18789/api/v1/chaos/experiments \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{
    "name": "AI Provider Latency Test",
    "description": "Validate workflow handles slow AI responses",
    "steadyStateHypothesis": "Workflow completes within 30s even with 5s AI latency",
    "rollbackOnFailure": true,
    "durationMs": 60000,
    "rules": [
      {
        "id": "ai-latency",
        "name": "Inject 2-5s AI latency",
        "targetType": "ai_provider",
        "targetId": "openai-primary",
        "fault": {
          "type": "latency",
          "minMs": 2000,
          "maxMs": 5000,
          "distribution": "normal"
        },
        "probability": 0.8,
        "enabled": true
      }
    ]
  }'
```

An experiment needs a name of up to 200 characters and at least one rule. `durationMs` is at least 1000 (default 60000), `probability` is between 0 and 1 (default 1), and the ids of the rules must differ.

## Viewing Experiments and Results

```bash
# List experiments
curl -H "Authorization: Bearer $TOKEN" http://localhost:18789/api/v1/chaos/experiments

# Results of an experiment, from runs of an earlier version
curl -H "Authorization: Bearer $TOKEN" http://localhost:18789/api/v1/chaos/experiments/<id>/results
```

`GET /api/v1/chaos/status` always reports `{ "enabled": false, "runningExperiments": 0 }`.

The command line has the same with `secureyeoman chaos list`, `show <id>`, `results <id>` and `status`. `chaos run` ends with an error, because no server runs experiments.
