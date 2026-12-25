# Simulation Engine

Give a personality a simulated clock, a mood, and entities with positions and relationships.

## Overview

The Simulation Engine keeps, for each personality, a tick-driven clock, an emotion and mood model based on Russell's circumplex, entities with positions and zones, and a graph of the relationships between them.

The engine runs only on the TypeScript gateway. What each server does:

| | Gateway | `sy-core` |
|---|---|---|
| Tick driver | Yes | A stored simulation can be read, paused and deleted. Starting, resuming and advancing answer `501` |
| Mood: read, event, history, reset | Yes | Yes, but the mood does not decay and does not influence the answers |
| Entities, zones, relationships, groups | Yes | List only |
| Proximity rules and events, interactions, experiments | Yes | No |

The data is stored in the `simulation` schema of the database. Only experiment sessions are kept in memory and are lost when the gateway restarts.

In the examples, `agent-alpha` stands for the id of a personality and `$TOKEN` for an access token.

## Tick Driver

The tick driver controls simulation time. Each tick advances the simulation state, triggers mood decay, processes spatial events, evaluates proximity rules, and decays relationship scores.

### Modes

| Mode | Description |
|------|-------------|
| `realtime` | Ticks fire every `tickIntervalMs` milliseconds (default 1000) |
| `accelerated` | Ticks fire `timeScale` times as often, at most every 10 ms |
| `turn_based` | Ticks advance only on explicit API calls |

### Per-Personality Configuration

Each personality can have its own tick config controlling tick interval, time scale, and mode:

```bash
curl -X POST http://localhost:18789/api/v1/simulation/tick/agent-alpha \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{
    "mode": "accelerated",
    "tickIntervalMs": 200,
    "timeScale": 5.0
  }'
```

`mode` is required. The request starts the simulation. After a restart of the gateway a running simulation stands still until you resume or start it again.

### Pause, Resume, Advance

```bash
curl -X POST -H "Authorization: Bearer $TOKEN" \
  http://localhost:18789/api/v1/simulation/tick/agent-alpha/pause
curl -X POST -H "Authorization: Bearer $TOKEN" \
  http://localhost:18789/api/v1/simulation/tick/agent-alpha/resume
curl -X POST -H "Authorization: Bearer $TOKEN" \
  http://localhost:18789/api/v1/simulation/tick/agent-alpha/advance

# Stop and delete the tick config
curl -X DELETE -H "Authorization: Bearer $TOKEN" \
  http://localhost:18789/api/v1/simulation/tick/agent-alpha
```

## Mood Engine

The mood engine models agent emotional state using Russell's circumplex model, mapping mood to two continuous dimensions: **valence** (negative to positive, -1 to 1) and **arousal** (calm to excited, 0 to 1).

### Mood Labels

The engine classifies the valence/arousal pair into one of 10 discrete labels: `ecstatic`, `excited`, `happy`, `content`, `calm`, `neutral`, `melancholy`, `sad`, `angry`, `anxious`.

### Mood Events and Decay

The mood of a personality begins with its first event, at valence 0 and arousal 0. This is also its baseline; the traits of the personality do not change it. On the gateway, each tick moves the mood 5% back towards the baseline. Without a running simulation it stays as it is.

On the gateway, the current mood is part of the system prompt, with a hint about the tone. The answers of the personality do not change the mood, only events do:

```bash
# Push a mood event
curl -X POST http://localhost:18789/api/v1/personalities/agent-alpha/mood/event \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{
    "eventType": "positive_feedback",
    "valenceDelta": 0.3,
    "arousalDelta": 0.1,
    "source": "user"
  }'

# Read current mood state
curl -H "Authorization: Bearer $TOKEN" \
  http://localhost:18789/api/v1/personalities/agent-alpha/mood

# Reset to baseline
curl -X POST -H "Authorization: Bearer $TOKEN" \
  http://localhost:18789/api/v1/personalities/agent-alpha/mood/reset
```

## Spatial Engine

The spatial engine keeps the positions of entities, named zones, and proximity rules that record an event when a spatial condition is met. Rules are checked at each tick.

### Entity Locations

```bash
curl -X POST http://localhost:18789/api/v1/simulation/spatial/agent-alpha/entities \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{
    "entityId": "npc-bob",
    "entityType": "npc",
    "zoneId": "town-square",
    "x": 10.0, "y": 20.0, "z": 0.0,
    "heading": 90, "speed": 1.5
  }'
```

### Zones

Named rectangles. An entity is inside when its `x` and `y` are, whatever its `z` and its `zoneId`:

```bash
curl -X POST http://localhost:18789/api/v1/simulation/spatial/agent-alpha/zones \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{
    "zoneId": "war-room",
    "name": "War Room",
    "minX": -50, "minY": -50,
    "maxX": 50, "maxY": 50
  }'
```

### Proximity Rules

6 trigger types govern spatial events:

| Trigger | Fires when... |
|---------|---------------|
| `enter_radius` | The source comes within `radiusThreshold` of the target |
| `leave_radius` | The source moves out of `radiusThreshold` |
| `enter_zone` | An entity enters a named zone |
| `leave_zone` | An entity exits a named zone |
| `approach` | The two come closer to each other, within `radiusThreshold` |
| `depart` | The two move apart, starting within `radiusThreshold` |

```bash
curl -X POST http://localhost:18789/api/v1/simulation/spatial/agent-alpha/rules \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{
    "triggerType": "enter_zone",
    "targetZoneId": "war-room",
    "cooldownMs": 60000,
    "moodEffect": { "valenceDelta": -0.1, "arousalDelta": 0.2 }
  }'
```

The radius triggers need `sourceEntityId`; without `targetEntityId` they apply to all other entities. The zone triggers need `targetZoneId`; without `sourceEntityId` they apply to all entities. `cooldownMs` and `moodEffect` are optional.

## Entity Relationship Graph

The relationship graph tracks persistent inter-entity relationships with affinity scores (-1 to 1), trust levels (0 to 1), and interaction counts. Relationships decay toward neutral at each tick.

### Relationship Types

8 built-in types: `ally`, `rival`, `neutral`, `mentor`, `student`, `trade_partner`, `family`, `custom`.

### CRUD

```bash
# Create a relationship
curl -X POST http://localhost:18789/api/v1/simulation/relationships/agent-alpha \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{
    "sourceEntityId": "npc-bob",
    "targetEntityId": "npc-alice",
    "type": "ally",
    "affinity": 0.5,
    "trust": 0.7
  }'

# List relationships (optional filters on the gateway: entityId, type, minAffinity, limit)
curl -H "Authorization: Bearer $TOKEN" \
  "http://localhost:18789/api/v1/simulation/relationships/agent-alpha?entityId=npc-bob"

# Get specific relationship
curl -H "Authorization: Bearer $TOKEN" \
  http://localhost:18789/api/v1/simulation/relationships/agent-alpha/npc-bob/npc-alice

# Update relationship
curl -X PUT http://localhost:18789/api/v1/simulation/relationships/agent-alpha/npc-bob/npc-alice \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{ "affinity": 0.8 }'
```

### Interaction Events

Recording an interaction auto-adjusts affinity and trust. If the relationship doesn't exist, it's created automatically. Interactions can optionally trigger mood effects.

```bash
curl -X POST http://localhost:18789/api/v1/simulation/relationships/agent-alpha/interact \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{
    "sourceEntityId": "npc-bob",
    "targetEntityId": "npc-alice",
    "eventType": "helped_in_combat",
    "affinityDelta": 0.3,
    "trustDelta": 0.15,
    "moodEffect": { "valenceDelta": 0.2, "arousalDelta": 0.1 }
  }'
```

### Groups

Manage named entity groups with membership:

```bash
# Create group
curl -X POST http://localhost:18789/api/v1/simulation/groups/agent-alpha \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{ "groupId": "faction-a", "name": "Faction Alpha", "members": ["npc-bob", "npc-alice"] }'

# Add member
curl -X POST http://localhost:18789/api/v1/simulation/groups/agent-alpha/faction-a/members \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{ "entityId": "npc-charlie" }'

# List members
curl -H "Authorization: Bearer $TOKEN" \
  http://localhost:18789/api/v1/simulation/groups/agent-alpha/faction-a/members
```

### Relationship Decay

Each tick moves relationships toward neutral:

- Affinity decays toward 0
- Trust decays toward 0.5
- `decayRate` per relationship, set when it is created (default 0.01)

## Experiment Runner (Autoresearch)

An experiment session has a set of parameters (`baselineParams`) and a metric. You submit changes to the parameters; each submission is a run, and a run that improves the metric becomes the new baseline.

```bash
# Create an experiment session
curl -X POST http://localhost:18789/api/v1/simulation/experiments/agent-alpha/sessions \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{
    "name": "lora-rank",
    "objective": "Find the best LoRA rank",
    "metricName": "char_similarity",
    "lowerIsBetter": false,
    "baselineParams": { "loraRank": 16, "datasetPath": "train.jsonl" },
    "budget": { "maxDurationMs": 3600000 }
  }'

# Submit a run
curl -X POST http://localhost:18789/api/v1/simulation/experiments/sessions/<session-id>/submit \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{ "description": "Higher rank", "modifications": { "loraRank": 32 } }'
```

A run trains an adapter with a [fine-tuning job](../ai-and-llm/training-ml.md#advanced-training), loads it into Ollama and has it answer the prompts of a dataset. The answer to the request comes when the run has ended. It needs Docker with a GPU, and the program `ollama` on the machine of the gateway with an Ollama server at `http://localhost:11434`, or at the address of the model settings if Ollama is the provider there.

- Parameters: `baseModel` (default `llama3.2:3b`), `datasetPath`, `loraRank`, `loraAlpha`, `batchSize`, `epochs`, `learningRate`, `warmupSteps`; and for the evaluation `evalDatasetPath` (default: the dataset of the training) and `maxEvalSamples` (default 200). `datasetPath` is required. Both datasets have to be in the [training directory](../ai-and-llm/training-ml.md#environment-variables), where a relative path starts, or in `/tmp/secureyeoman-datasets`.
- `metricName` is one of `char_similarity`, `exact_match`, `tool_name_accuracy` and `tool_arg_match`. For these, set `lowerIsBetter` to `false`; the default is `true`.
- `budget.maxDurationMs` is the time for the training, 5 minutes by default. When it is over, the training is stopped and the run fails.
- A session makes one run at a time. A run that is submitted meanwhile is refused with `409`.

### Runs that the Gateway Proposes

When the simulation of the personality runs, the gateway can search by itself. Say in `constraints` what it may change:

```json
{
  "constraints": {
    "mutableKeys": ["loraRank", "learningRate"],
    "bounds": { "loraRank": { "min": 4, "max": 64 }, "learningRate": { "min": 0.00001, "max": 0.001 } }
  }
}
```

At a tick, the model of the gateway proposes the next run from the results so far, and the gateway carries it out. This goes on, run after run, until you pause or complete the session, and each run costs computing time and tokens. When a run fails or the model proposes nothing usable, the session is paused. Without `mutableKeys` only submitted runs are made.

## Dashboard Panel

The page `/simulation` of the dashboard shows the data of one personality, whose id you enter at the top:

- **Tick Driver tab**: Current tick count, mode, time scale, paused state. Controls to start, pause, resume, advance and stop.
- **Mood tab**: Valence and arousal progress bars, mood label badge, event submission form, reset control, event history.
- **Spatial tab**: Entity table with positions, zones with their corners.
- **Relationships tab**: Relationship table with affinity, trust and interaction counts, groups with their members.

The entry **Simulation** appears in the sidebar when `allowSimulation` is `true` in the security policy. There is no switch for it in the dashboard. Set it with `secureyeoman policy set allowSimulation true` or through the API:

```bash
curl -X PATCH http://localhost:18789/api/v1/security/policy \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{ "allowSimulation": true }'
```

The setting only decides about the entry. The address `/simulation` and the API work without it.

## REST API Overview

All endpoints are under `/api/v1/simulation/` and `/api/v1/personalities/`. For what `sy-core` has of them, see the [Overview](#overview). Key groups:

| Prefix | Operations |
|--------|------------|
| `/simulation/tick/:personalityId` | Start, read, delete + pause/resume/advance |
| `/personalities/:id/mood` | Mood state, events, history, reset |
| `/simulation/spatial/:personalityId/entities` | Set, list and delete entity locations |
| `/simulation/spatial/:personalityId/zones` | Create, list and delete zones |
| `/simulation/spatial/:personalityId/rules` | Create, list and delete proximity rules |
| `/simulation/spatial/:personalityId/proximity` | Proximity event history |
| `/simulation/relationships/:personalityId` | Relationship CRUD + interactions + events |
| `/simulation/groups/:personalityId` | Create, list and delete groups + member management |
| `/simulation/experiments/:personalityId/sessions` | Create and list experiment sessions |
| `/simulation/experiments/sessions/:sessionId` | Read a session, pause/resume/complete, submit, runs, best |

## License Requirement

The simulation belongs to the features of the **enterprise** tier. By default nothing is restricted. When the gateway enforces licenses, the routes answer `402` without a license for `simulation`. See the [Licensing guide](../enterprise/licensing.md) for details on tier management.
