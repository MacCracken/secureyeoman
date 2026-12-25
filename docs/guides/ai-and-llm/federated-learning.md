# Federated Learning Guide

Federated learning is meant to let multiple SecureYeoman instances improve a model together without sharing raw data: each participant trains locally and submits model updates, which a coordinator aggregates.

> **Not available yet.** Neither server can run a federated training.
>
> - The gateway, which the released binaries and the published container image contain, does not offer the routes (`404`). It accepts the section `federatedLearning` in its configuration file, but nothing reads it.
> - `sy-core` can register participants and list what is stored. Creating a session, starting a round, submitting an update and aggregating answer `501`.
>
> The source code of the gateway contains aggregation strategies and differential privacy, but no running server uses them.

The examples below are for `sy-core`. `$TOKEN` is an access token of an administrator.

## Register Participants

```bash
curl -X POST http://127.0.0.1:18789/api/v1/federated/participants \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"peerId": "instance-a", "name": "Region US-East", "datasetSize": 5000}'
```

`peerId` and `name` are required. The answer contains the ID of the participant, which starts with `fp-`.

## Participant Heartbeat

A heartbeat records when a participant was last seen. A participant that sends none keeps its status; nothing marks it as disconnected.

```bash
curl -X POST http://127.0.0.1:18789/api/v1/federated/participants/<id>/heartbeat \
  -H "Authorization: Bearer $TOKEN"
```

## API Reference

| Method | Path | `sy-core` |
|--------|------|-----------|
| GET | `/api/v1/federated/participants` | List participants |
| POST | `/api/v1/federated/participants` | Register a participant |
| POST | `/api/v1/federated/participants/:id/heartbeat` | Record a heartbeat |
| GET | `/api/v1/federated/sessions` | List sessions (empty: none can be created) |
| POST | `/api/v1/federated/sessions` | `501` |
| GET | `/api/v1/federated/sessions/:id` | Get a session |
| POST | `/api/v1/federated/sessions/:id/pause`, `/resume`, `/cancel` | Change the status of a session |
| GET | `/api/v1/federated/sessions/:id/rounds` | List rounds |
| POST | `/api/v1/federated/sessions/:id/rounds` | `501` |
| GET | `/api/v1/federated/rounds/:id` | Get a round |
| GET | `/api/v1/federated/rounds/:id/updates` | List updates |
| POST | `/api/v1/federated/rounds/:id/updates` | `501` |
| POST | `/api/v1/federated/rounds/:id/aggregate` | `501` |
