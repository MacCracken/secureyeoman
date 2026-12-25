# Inference Optimization Guide

This guide covers the response cache, batch inference and model warming, and says which of them work today.

| Feature | Gateway (released binaries, published image) | `sy-core` (built by this repository's `Dockerfile`) |
|---------|----------------------------------------------|------------------------------------------------------|
| Response cache | Works | Not available |
| Batch inference | Works, with the Pro license | Lists, shows and cancels stored jobs; creating one answers `501` |
| Model warming | Works for Ollama, on request | Not available: `501` |
| Semantic cache | Not available | Not available |
| Speculative decoding | Not available | Not available |

## Response Cache

The gateway keeps the answers of the AI provider in memory and returns a kept answer when exactly the same request comes again. This saves tokens on repeated questions.

### Configuration

The cache is on by default. Change it in the YAML configuration file of the gateway:

```yaml
model:
  responseCache:
    enabled: true
    ttlMs: 300000
    maxEntries: 1000
```

| Field        | Default  | Description                                                            |
|--------------|----------|------------------------------------------------------------------------|
| `enabled`    | `true`   | Keep answers in memory                                                 |
| `ttlMs`      | `300000` | Lifetime of an entry in milliseconds (5 minutes; at most 24 hours)     |
| `maxEntries` | `1000`   | Entries kept before the oldest is dropped (at most 10,000)             |

### How It Works

1. The key is made of the provider, the model, all messages, the temperature, the maximum number of tokens and the names of the tools. A request that differs in any of them is not a hit.
2. Only answers that are not streamed are kept.
3. The cache lives in the memory of the process. It is empty after a restart and is not shared between instances.

There is no comparison by meaning: a rephrased question is a new request.

### Cache Statistics

```bash
curl http://127.0.0.1:18789/api/v1/ai/cache/stats \
  -H "Authorization: Bearer <token>"
```

Response of the gateway:

```json
{
  "lru": { "hits": 12, "misses": 340, "entries": 87, "hitRate": 0.034 },
  "semantic": null
}
```

`semantic` is always `null`. On `sy-core`, `lru` is `null` too. There is no route that empties the cache: `POST /api/v1/ai/cache/clear` answers `503` on the gateway and `501` on `sy-core`. Restart the gateway to empty it.

## Batch Inference

The gateway answers a list of prompts in the background, 5 at a time, with the current model. The role needs the permission `ai:write`, which only `admin` has.

| Method | Path | Gateway | `sy-core` |
|--------|------|---------|-----------|
| `POST` | `/api/v1/ai/batch` | `202` with the job; the prompts run in the background | `501` |
| `GET` | `/api/v1/ai/batch` | Lists the last 100 jobs | Lists stored jobs |
| `GET` | `/api/v1/ai/batch/{id}` | Shows a job with its answers | Shows a stored job |
| `DELETE` | `/api/v1/ai/batch/{id}` | Cancels a job; what was answered stays | Cancels a stored job |

```json
{
  "name": "Translations",
  "prompts": [
    { "id": "1", "prompt": "Translate to French: good morning", "systemPrompt": "Answer with the translation only." }
  ],
  "concurrency": 3
}
```

A batch has at most 10,000 prompts; `concurrency` can be 5 at most. The prompts go straight to the model: without a personality, tools, memories or guardrails. A finished job has the `status` `completed`, or `failed` if not one prompt was answered, and in `results` a `response` or an `error` for each `promptId`. A job that a restart of the gateway interrupts is not continued and stays `running`: cancel it and submit the rest again. The command line has no command for batches.

## Model Warming

`POST /api/v1/ai/warmup` with `{ "model": "llama3.2:3b" }` makes Ollama load the model and keep it for 30 minutes; a `systemPrompt` is read in beforehand too. The answer says in `warmed` whether it worked. The gateway asks the Ollama that is set as `model.baseUrl`, or `http://localhost:11434` with another provider. `sy-core` answers `501`, and neither server warms a model by itself. To keep every model loaded, set Ollama's own `OLLAMA_KEEP_ALIVE`, or send it a request with `keep_alive`:

```bash
curl http://localhost:11434/api/generate \
  -d '{"model": "llama3.2:3b", "keep_alive": "30m"}'
```

## Speculative Decoding

The configuration of the gateway accepts a `model.draftModel`, but nothing uses it.
