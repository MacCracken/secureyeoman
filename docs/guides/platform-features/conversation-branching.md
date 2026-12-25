# Conversation Branching Visualization

Explore and analyze conversation branch trees with the Branch Explorer.

## Overview

When you fork a conversation from any message, SecureYeoman creates a branch tree. The Branch Explorer shows this tree in four views.

## Opening the Branch Explorer

1. Navigate to **Chat** and select a conversation
2. Click the branch icon (**View branch tree**) in the bar above the messages
3. The Branch Explorer opens as a side panel with four tabs

## Views

### Tree View

The default view renders the branch hierarchy as a graph. Each node shows:
- Conversation title
- Message count
- Quality score (when available), from 0 to 1 — see [Quality Scores](#quality-scores)
- Branch label

Click any node to navigate to that conversation. The active conversation is highlighted with a primary-color ring.

### Timeline View

Shows all branches in depth-first order as a vertical timeline. Each entry displays:
- **Depth indicator** — Color-coded dot showing tree depth (blue=0, purple=1, cyan=2, etc.)
- **Title** — Conversation title
- **Quality score** — Color-coded (green from 0.8, blue from 0.6, yellow from 0.4, orange from 0.2, red below)
- **Model badge** — Which AI model was used
- **Branch label** — Optional label set during branching
- **Fork index** — Which message the branch was forked from

Click any timeline entry to navigate to that conversation.

### Stats View

Aggregate statistics across the entire branch tree:
- **Total Branches** — Number of conversations in the tree
- **Max Depth** — Deepest level of branching
- **Leaf Branches** — Branches with no children (endpoints)
- **Avg Quality** — Approximate mean of the scored branches, computed from the histogram
- **Quality Histogram** — 5-bucket distribution from 0–1 with color-coded bars
- **Model Breakdown** — Count of branches per AI model, sorted by usage

### Compare View

Choose a **source** and a **target** branch and click **Compare**. The dropdowns show all branches indented by depth with quality scores. **Compare** opens the source branch in the chat; the dashboard has no side-by-side view of two branches yet.

## Quality Scores

A score starts at 0.5 and goes down when your messages correct the assistant ("try again", "incorrect"), when a message looked like a prompt injection, or when the mood of the conversation is negative. Feedback buttons do not change it. A conversation is scored once:

- **TypeScript gateway** — every 5 minutes, for conversations without a score
- **`sy-core`** — only on request, with `POST /api/v1/training/quality/score`

## Branching a Conversation

### From the UI
Point at a message and click its branch icon (**Branch from this message**). The new conversation has all messages up to this one and opens at once. A label can be set only through the API.

### From the API
```bash
curl -X POST http://localhost:18789/api/v1/conversations/{id}/branch \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"messageIndex": 3, "branchLabel": "experiment-gpt4"}'
```

`messageIndex` counts from 0; the message with this index is the last one copied. `title` is optional.

## Replay

Replay asks your messages of a conversation again, of another model. In the chat, click **Replay with different model** next to the branch icon, or use the API:

```bash
curl -X POST http://localhost:18789/api/v1/conversations/{id}/replay \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"model": "claude-opus-4-6", "provider": "anthropic"}'
```

The server answers at once with `replayConversationId` and `replayJobId`; the replies arrive in the new conversation, which is a branch of the original. `GET /api/v1/replay-jobs/{id}` tells whether the job is finished.

## Batch Replay

Only the TypeScript gateway can replay several conversations with one request. `sy-core` has no such route, and the dashboard has no page for it.

```bash
curl -X POST http://localhost:18789/api/v1/conversations/replay-batch \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{
    "sourceConversationIds": ["conv-1", "conv-2", "conv-3"],
    "replayModel": "gpt-4-turbo",
    "replayProvider": "openai"
  }'
```

`GET /api/v1/replay-jobs/{id}/report` compares the quality scores of the original and the replayed conversations, with wins, losses and ties. The scores are read when the replay ends. A new conversation has none until the gateway scores it, so the comparison is often empty. On `sy-core` this report answers `501`.
