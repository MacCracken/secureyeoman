# Continual Learning Guide

This guide covers dataset refresh jobs, drift detection, and online model updates.

## Overview

Continual learning is about keeping fine-tuned models current as user behavior evolves. There are three parts:

1. **Dataset Refresh** -- records which new conversations qualify as training data
2. **Drift Detection** -- compares recent conversation quality with a stored baseline
3. **Online Updates** -- starts a small training run on chosen conversations

You start each of them with a request to the API, and nothing connects them: a refresh does not start an update, and a drift does not either. There is no configuration section and no command for them.

| Part | TypeScript gateway (released binaries, published image) | `sy-core` |
|------|------------------|-----------|
| Dataset refresh | Yes | Lists and deletes jobs; creating and running answer 501 |
| Drift detection | Yes | Yes |
| Online updates | Yes, needs Docker with a GPU | Lists jobs; starting one answers 501 |

The routes need a token whose role has the `training` permissions. With license enforcement on, creating a refresh job on the gateway needs an **enterprise** license (`adaptive_learning` feature).

## Conversation Quality

Refresh and drift detection use the quality score of a conversation. It starts at 0.5 and goes down for corrections by the user, suspected prompt injection and negative sentiment, within 0.0 to 1.0.

The gateway scores new conversations every five minutes. `sy-core` scores them only when you ask for it. The same request works on both servers:

```
POST /api/v1/training/quality/score
```

It answers `{ "scored": 12 }`, at most 200 conversations per request.

## Dataset Refresh

### Create a Job

```
POST /api/v1/training/dataset-refresh/jobs
{
  "name": "weekly",
  "curationRules": {
    "qualityThreshold": 0.4,
    "maxSamples": 1000
  }
}
```

| Rule | Default | Description |
|------|---------|-------------|
| `qualityThreshold` | `0` | Lowest quality score that qualifies. Conversations without a score always qualify |
| `maxSamples` | `500` | Most conversations that one run takes |

The request also takes `targetDatasetId` and `scheduleCron`. Both are stored with the job and have no effect: no job runs on a schedule. To repeat a job, call its `run` route from a scheduler of your own.

### Run, List, Delete

```
POST   /api/v1/training/dataset-refresh/jobs/{id}/run
GET    /api/v1/training/dataset-refresh/jobs
DELETE /api/v1/training/dataset-refresh/jobs/{id}
```

A run takes the conversations created since the last one it took, applies the rules, adds their number to `samplesAdded` and remembers how far it came. It answers `{ "samplesAdded": 347 }`.

> A run only counts. It does not write the conversations into a dataset. To get the data, export it: see [Dataset Export](training-ml.md#dataset-export).

## Drift Detection

### Store a Baseline

```
POST /api/v1/training/drift/baselines
{
  "personalityId": "<personality id>",
  "threshold": 0.15
}
```

The server computes mean and standard deviation over all scored conversations of the personality and stores them. It answers 409 while none of them has a score.

### Check for Drift

```
POST /api/v1/training/drift/check
```

For every baseline the server takes the conversations that were scored since the baseline was stored. A baseline with fewer than five of them is left out. The answer:

```json
{
  "snapshots": [
    {
      "id": "...",
      "baselineId": "...",
      "currentMean": 0.41,
      "currentStddev": 0.09,
      "sampleCount": 58,
      "driftMagnitude": 1.08,
      "alertTriggered": true,
      "computedAt": "2026-12-04T08:00:00.000Z"
    }
  ]
}
```

- `driftMagnitude` is the distance between the two means, in standard deviations of the baseline. It counts improvement as well as decline.
- `alertTriggered` is true if the magnitude is above the `threshold` of the baseline (default `0.15`).

Checks run only when you ask for them. A drift is stored in the snapshot, and the gateway writes a warning to its log. No alert rule, notification or metric follows from it.

### History

```
GET /api/v1/training/drift/baselines
GET /api/v1/training/drift/baselines/{id}/snapshots
```

## Online Updates

Available on the gateway only.

### Start an Update

```
POST /api/v1/training/online-updates
{
  "personalityId": "<personality id>",
  "adapterName": "my-adapter-v4",
  "conversationIds": ["conv-1", "conv-2"],
  "gradientAccumulationSteps": 4,
  "replayBufferSize": 100
}
```

`personalityId`, `adapterName` and `conversationIds` are required. The other two are shown with their defaults.

### How It Works

1. The conversations are written in ShareGPT format to `train.jsonl`, in a directory of the job below `/tmp/secureyeoman-online-update`.
2. The gateway starts the container image `ghcr.io/secureyeoman/online-trainer:latest` with `docker run --gpus all` and mounts that directory at `/workspace`. The settings are in `config.json`, always with one epoch.
3. When the container ends, the job becomes `completed`, or `failed` if the container ended with an error or could not be started; `errorMessage` then has the reason. The whole output is in `<job id>.log` beside the directory of the job.

Without the training libraries, the script `scripts/train_online.py` only writes a placeholder and reports success, so check the adapter in `adapter/`.

The update is `running` while Docker still downloads the image. Download it with `docker pull` before the first update.

The adapter stays in the job's directory (`adapter/`). Registering it with Ollama and giving it to a personality is up to you.

### Follow an Update

```
GET /api/v1/training/online-updates
GET /api/v1/training/online-updates/{id}
```

## Recommendations

- Store a new baseline after each change of the model. The old one stays and is still checked.
- Look at `samplesAdded` over time. If it stops growing, few conversations qualify, or the rules are too strict.
- Compare the new adapter with the old one before you deploy it, for example with an [evaluation](training-ml.md#evaluation) on the gateway.
