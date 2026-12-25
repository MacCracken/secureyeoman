# Knowledge & Memory

This guide covers SecureYeoman's document-oriented knowledge base, citation and grounding features, per-personality memory scoping, cognitive memory, and conversation branching with replay.

> **Two servers.** The TypeScript gateway is what the released binaries and the published container image contain. `sy-core` is the Rust server that `Dockerfile` and `docker-compose.yml` in this repository build. They do not offer the same functions yet; the differences are named below.

---

## Knowledge Base & RAG Platform

The knowledge base stores **documents** -- files, web pages, GitHub wiki pages, or raw text -- and makes their content available to the AI. Each document is:

1. Ingested (text extracted from the file/URL)
2. Split into chunks
3. Stored as knowledge entries, one per chunk

In the chat, chunks that fit the message are added to the prompt.

**Semantic search** finds entries by meaning and needs an embedding model. `sy-core` has it when an embedding provider that fits its index is configured, see [Semantic Search with Ollama](ollama-embeddings.md). The gateway needs an embedding model and a vector store, see [`brain.vector`](../../configuration.md); this is off by default. Without semantic search, memories and knowledge are found by their words, and the dashboard tab **Semantic Search** and the `kb_search` tool answer with an error.

### Prerequisites

- SecureYeoman running (core + MCP)
- At least one active personality configured
- Optional: a GitHub personal access token for private repository wiki sync

### Adding Documents

#### Via Dashboard

Navigate to **Agents > Vector Memory** and open the **Documents** tab. Documents for all personalities are also under **Organization > Knowledge Base**.

**Upload a File**

1. Open the **Documents** sub-tab.
2. Drag a file onto the upload zone, or click **Choose File**.
3. The dashboard takes text and Markdown files: `.md`, `.markdown`, `.txt`, `.text`. PDF and HTML files go through the [REST API](#via-rest-api) of the gateway.
4. Before that, choose the personality the document belongs to, or **Global (All Personalities)**. The file is stored as soon as you choose it.

**Paste Text**

1. Open the **Add Text** sub-tab.
2. Fill in the title and paste the content.
3. Save. The text becomes a document.

Web pages and GitHub repositories have no form in the dashboard. Use the REST API of the gateway:

- **Web page** (`ingest-url`): the page HTML is fetched, tags stripped, and the resulting text ingested. Only the page at the given URL is fetched.
- **GitHub repository** (`connectors/github-wiki`): all `.md` files in the root of the repository are fetched via the GitHub API and ingested. For private repositories, set `GITHUB_TOKEN` in the environment.

#### Via MCP Tools

The AI can manage the knowledge base using these tools. They are off by default. Set `MCP_EXPOSE_KNOWLEDGE_BASE=true` for the MCP service to enable them; for the chat of the gateway, also switch on **Knowledge Base Access** under **Connections > MCP**.

**`kb_add_document`**

```
kb_add_document(
  content: string,       // URL (https://...) or raw text
  title?: string,        // For text; 'Untitled' without it
  personalityId?: string,
  visibility?: 'private' | 'shared'
)
```

If `content` starts with `http://` or `https://`, the tool ingests the URL (gateway only). Otherwise, it ingests the content as raw text.

**`kb_search`**

```
kb_search(
  query: string,
  personalityId?: string,
  topK?: number,         // Default: 5
  minScore?: number      // Default: 0.6
)
```

Returns the knowledge entries closest in meaning to the query. It needs semantic search (see [above](#knowledge-base--rag-platform)).

**`kb_list_documents`**

```
kb_list_documents(
  personalityId?: string,
  visibility?: 'private' | 'shared'
)
```

Returns all ingested documents matching the filter.

**`kb_delete_document`**

```
kb_delete_document(id: string)
```

Deletes the document record **and** all its chunks. The knowledge base is immediately updated.

#### Via REST API

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/v1/brain/documents/upload` | Multipart file upload, field `file` (max 20 MB; gateway only) |
| `POST` | `/api/v1/brain/documents/ingest-url` | `{ url, personalityId?, visibility? }` (gateway only) |
| `POST` | `/api/v1/brain/documents/ingest-text` | `{ text, title, personalityId?, visibility? }` |
| `POST` | `/api/v1/brain/documents/connectors/github-wiki` | `{ owner, repo, personalityId? }` (gateway only) |
| `GET` | `/api/v1/brain/documents` | List (query: `personalityId?`, `visibility?`) |
| `GET` | `/api/v1/brain/documents/:id` | Get one document |
| `DELETE` | `/api/v1/brain/documents/:id` | Delete document + chunks |
| `GET` | `/api/v1/brain/knowledge-health` | Health stats (query: `personalityId?`; gateway only) |

### Document Formats

| Extension | Format | Extraction method |
|-----------|--------|-------------------|
| `.txt` | `txt` | Used as-is |
| `.md` | `md` | Used as-is |
| `.html` / `.htm` | `html` | HTML tags stripped, entities decoded |
| `.pdf` | `pdf` | `pdf-parse` library |
| URL | `url` | Fetched as HTML, then stripped |

### Access Control

#### Private vs. Shared

Which personalities find a document in the chat depends on the personality it was ingested for:

| `personalityId` at ingest time | Who finds it |
|-----------|----------------|
| Set | Only this personality, and personalities with [Omnipresent Mind](#omnipresent-mind-shared-pool) |
| Left out | All personalities |

`visibility` (`private` or `shared`) is stored as a label with the document. It can be filtered by in the list, but it does not open a document of one personality to the others.

**Recommended pattern:**

- **Without a personality**: product documentation, public knowledge, reference material used by all personalities.
- **With a personality**: personality-specific context, role-specific procedures, persona background.

### Knowledge Health

The **Health** sub-tab shows how many documents and chunks there are, and how many documents are in progress or have failed.

`GET /api/v1/brain/knowledge-health` of the gateway returns the totals and the number of documents per format. Its query figures (`recentQueryCount`, `avgTopScore`, `lowCoverageQueries`) stay empty: queries are not recorded.

### Security Considerations

- **URL validation**: The ingest-URL endpoint only fetches `http`/`https` URLs and refuses names and addresses of the local network (`localhost`, `127.0.0.1`, `10.*`, `172.*`, `192.168.*`, `*.internal`, `*.local`). It looks at the name in the URL only, not at the address it resolves to. If internet access must be restricted, use a network-level egress policy.
- **File size**: Uploads are limited to 20 MB per file. For larger documents, split them.
- **PDF parsing**: `pdf-parse` runs in the same process as the gateway. A PDF that it cannot read leaves the document in status `error`.
- **GitHub token**: Use a fine-grained personal access token scoped to `Contents: Read` on the specific repository. Set it as `GITHUB_TOKEN` in the environment. Tokens are never stored -- they are read from the environment at request time.

### Knowledge Base Troubleshooting

**Document stuck in `processing`** -- If a document stays in `processing` after 30 seconds, the ingestion likely threw an unhandled error. Check core server logs for a stack trace. You may need to delete the document and re-ingest.

**PDF shows status `error`** -- `pdf-parse` may fail on encrypted or malformed PDFs. Convert to `.txt` or `.md` before uploading.

**The GitHub connector returns no documents** -- Despite its name, the connector reads the `.md` files in the root of the repository itself, not the separate pages of a GitHub Wiki. For private repos, verify `GITHUB_TOKEN` has `Contents: Read` permission.

**`kb_search` returns no results** -- Check the Health panel; if **Chunks** is 0, no documents have been successfully ingested. If the tool answers with an error, the server has no semantic search (see [above](#knowledge-base--rag-platform)). Lower `minScore` (default 0.6) -- try 0.3 for broader recall. Verify the personality filter matches the documents' `personalityId`.

---

## Citations & Grounding

Citations and grounding are functions of the gateway. `sy-core` keeps the settings with the personality, but its chat does not use them yet.

### Enabling Citations

Citations are enabled per personality with two fields of its `body`. The dashboard has no switch for them; set them with `PUT /api/v1/soul/personalities/:id`:

```json
{
  "body": {
    "...": "all other fields of the current body",
    "enableCitations": true,
    "groundednessMode": "off"
  }
}
```

The request replaces the whole `body`. Read the personality first (`GET /api/v1/soul/personalities`), change the two fields and send its complete `body`; fields that you leave out are lost.

When enabled, the AI system prompt includes a numbered source list instructing the model to produce inline `[1]`, `[2]` citations referencing retrieved knowledge base documents and memories.

### Groundedness Modes

The `groundednessMode` setting controls how ungrounded claims are handled:

| Mode | Behavior |
|------|----------|
| `off` (default) | No grounding check performed |
| `annotate_only` | Ungrounded sentences get `[unverified]` appended |
| `block_unverified` | The chat answers with an error if the grounding score is below 0.3 |
| `strip_unverified` | Ungrounded sentences removed from response |

Grounding is checked using token-overlap similarity between each response sentence and the retrieved source texts. A sentence is considered grounded if its best match score is at least 0.25. Sentences of fewer than four words always count as grounded. The grounding score is the share of grounded sentences. Without sources, nothing is checked.

### Source Types

Citations can reference four source types:

- **memory** -- Episodic/semantic memories from the brain
- **knowledge** -- Knowledge base entries
- **document_chunk** -- Specific chunks from ingested documents
- **web_search** -- Results from web search tool calls

### Document Provenance Scoring

Each knowledge base document can be scored on 8 provenance dimensions:

1. **Authority** (0.0--1.0) -- Credibility of the source
2. **Currency** (0.0--1.0) -- Timeliness of the information
3. **Objectivity** (0.0--1.0) -- Neutrality / freedom from bias
4. **Accuracy** (0.0--1.0) -- Factual correctness
5. **Methodology** (0.0--1.0) -- Research rigor
6. **Coverage** (0.0--1.0) -- Breadth of topic coverage
7. **Reliability** (0.0--1.0) -- Consistency and reproducibility
8. **Provenance** (0.0--1.0) -- Chain-of-custody clarity

The composite `trust_score` is a weighted average of these dimensions. Documents with no provenance data default to 0.5.

#### Provenance API

```bash
# Get provenance scores
GET /api/v1/brain/documents/:id/provenance

# Update provenance scores
PUT /api/v1/brain/documents/:id/provenance
Content-Type: application/json
{
  "scores": {
    "authority": 0.9,
    "currency": 0.8,
    "objectivity": 0.7,
    "accuracy": 0.9,
    "methodology": 0.6,
    "coverage": 0.8,
    "reliability": 0.85,
    "provenance": 0.9
  }
}
```

### Citation Feedback

Users can provide relevance feedback on individual citations:

```bash
POST /api/v1/brain/citations/:messageId/feedback
Content-Type: application/json
{
  "citationIndex": 1,
  "sourceId": "source-uuid",
  "relevant": false
}
```

The feedback is stored. Nothing else uses it yet, and the dashboard has no button for it.

### Grounding Stats

Get aggregate grounding statistics for a personality:

```bash
GET /api/v1/brain/grounding/stats?personalityId=<id>&windowDays=30
```

Returns average score, total messages checked, and count of low-grounding messages.

### Citations Dashboard

When citations are enabled:

- Assistant messages show a **Sources** section with numbered references, type badges, and document titles.
- With a groundedness mode other than `off`, the grounding score is shown there as a percentage with a green, yellow or red dot.

---

## Per-Personality Memory Scoping

Each personality maintains its own private pool of memories and knowledge. By default, one personality's context does not appear in another's recall. The **Omnipresent Mind** toggle gives an orchestrator personality read access to the shared cross-agent pool.

### Default Behaviour (Isolated)

When a personality creates a memory during a chat session it is stored with that personality's `personality_id`. When it recalls context, it gets only its own memories and knowledge, and entries with no owner.

```
T.Ron   recalls -> only T.Ron entries + entries with no owner
FRIDAY  recalls -> only FRIDAY entries + entries with no owner
```

> **Gateway**: memories with no owner are left out when a personality recalls; knowledge with no owner is included.

### Omnipresent Mind (Shared Pool)

When **Omnipresent Mind** is enabled on a personality, its queries carry no personality filter -- it sees every memory and knowledge entry in the system, regardless of which personality created it.

```
OrchestratorAI (omnipresent: true) recalls -> all entries from all personalities
```

### Entries Without an Owner

Entries created without a personality have a `NULL` personality ID. `sy-core` includes them in the recall results of every personality. The gateway does so for knowledge only.

### Enabling Omnipresent Mind

1. Open the target personality under **Personality** for editing.
2. Navigate to the **Brain - Intellect** section.
3. Toggle **Omnipresent Mind** on.
4. Save.

> **Warning**: An omnipresent personality can read memories from every other agent on the system. Only enable this for trusted orchestrator agents.

### Heartbeat Stats

The view **Security > Automations > Heartbeats** displays per-personality memory stats of the gateway. Each row in the `system_health` check execution log reflects counts scoped to that personality:

```
T.Ron   -- Memories: 45, Knowledge: 2, RSS: 198MB, Heap: 85/113MB
FRIDAY  -- Memories: 12, Knowledge: 1, RSS: 198MB, Heap: 85/113MB
```

RSS and Heap remain process-level figures -- all personalities share the same Node.js process. Only the memory/knowledge counts are personality-scoped. An omnipresent personality shows the full system aggregate.

#### Per-Personality Self-Identity

At startup, the gateway creates a `self-identity` knowledge entry per enabled personality, scoped to that personality's ID, with content `"I am {name}"`.

Generic entries (`hierarchy`, `purpose`, `interaction`) remain global -- shared by all personalities.

### Dashboard -- Vector Memory Explorer

The **Agents** page shows a personality filter dropdown at the top of the **Vector Memory** tab:

- **All Personalities** -- shows all entries.
- **Specific personality** -- filters memories, knowledge, and semantic search to that personality.

Vector Memory is the first/default tab in the Agents page.

### Scoped Brain Endpoints

These brain query endpoints accept an optional `?personalityId=` query parameter:

| Endpoint | Purpose |
|----------|---------|
| `GET /api/v1/brain/memories?personalityId=<id>` | List memories for one personality |
| `GET /api/v1/brain/knowledge?personalityId=<id>` | List knowledge for one personality |
| `GET /api/v1/brain/stats?personalityId=<id>` | Stats scoped to one personality |
| `GET /api/v1/brain/search/similar?query=<text>&personalityId=<id>` | Semantic search scoped to one personality |

Omit `personalityId` to get unscoped (system-wide) results.

### Memory Scoping Scenarios

**Dedicated security agent (isolated)** -- A personality set to isolated mode (default) accumulates its own context over time without memories from other personalities appearing in its recall.

**Orchestrator that coordinates all agents** -- Create a supervisor personality and enable **Omnipresent Mind**. It can recall memories from all agents, giving it full situational awareness for coordination tasks.

**Checking what a specific personality knows** -- Use the API:

```bash
curl -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:18789/api/v1/brain/stats?personalityId=<personality-uuid>"
curl -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:18789/api/v1/brain/memories?personalityId=<personality-uuid>&limit=20"
```

### Memory Scoping Troubleshooting

**Stats look identical for all personalities** -- Entries without an owner appear in everyone's count.

**Personality sees zero memories** -- A newly created personality has no history. This is expected.

**Omnipresent personality still shows low counts** -- Verify the toggle is saved: check the personality in `GET /api/v1/soul/personalities` and confirm `body.omnipresentMind === true`. If the field is missing or false, the personality is in isolated mode.

---

## Cognitive Memory

### What Works

Recall can rank memories by how often and how recently they were used (ACT-R activation).

- **Gateway**: off by default. Turn it on in the configuration file. It then also takes into account which entries were recalled together (Hebbian associations).

  ```yaml
  brain:
    cognitiveMemory:
      enabled: true
      activationWeight: 0.3 # weight of the activation against the content match (0 to 1)
  ```

- **`sy-core`**: always part of the ranking, without associations.

`GET /api/v1/brain/cognitive-stats` shows the figures.

### Not Available

The following parts exist in the source code of the gateway, but nothing starts them, and `sy-core` does not have them. Their settings are accepted and have no effect:

- Context-dependent retrieval (`brain.contextRetrieval`)
- Working memory with predictive pre-fetch (`brain.workingMemory`)
- Salience classification (`brain.salience`)
- Reconsolidation, schema clustering, retrieval optimization and RAG evaluation. The routes `/api/v1/brain/working-memory`, `/schemas`, `/reconsolidation`, `/retrieval-optimizer` and `/rag-eval` do not exist on a running server.

---

## Conversation Branching & Replay

SecureYeoman supports git-like branching for conversations: fork from a message, replay with a different model, and a tree of the branches. The gateway can also replay several conversations at once.

### Branching

#### Fork from a Message

Click **Branch from this message** on a message bubble to create a new conversation that starts with all messages up to and including that point. The new conversation is linked to the original as a child branch.

```bash
curl -X POST http://127.0.0.1:18789/api/v1/conversations/<id>/branch \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"messageIndex": 3, "title": "Experiment A", "branchLabel": "test-v2"}'
```

#### View Branch Tree

Click **View branch tree** in the chat header to see the branches of the current conversation. Each node shows:
- Conversation title
- Message count
- Quality score (if scored)
- Branch label

Click any node to navigate to that conversation.

#### List Child Branches

```bash
GET /api/v1/conversations/:id/branches
# -> { branches: Conversation[] }
```

This route is only in the gateway. `GET /api/v1/conversations/:id/tree` is in both servers.

### Replay

#### Single Replay

Replay a conversation with a different model with **Replay with different model** in the chat header, or with the API. All user messages are re-sent to the new model, generating fresh assistant responses.

```bash
curl -X POST http://127.0.0.1:18789/api/v1/conversations/<id>/replay \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"model": "gpt-4o", "provider": "openai"}'
# -> { replayConversationId, replayJobId }
```

The replay runs asynchronously. Check progress:
```bash
GET /api/v1/replay-jobs/:id
```

#### Batch Replay

Compare multiple conversations against a new model (gateway only, no dashboard page):

```bash
curl -X POST http://127.0.0.1:18789/api/v1/conversations/replay-batch \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{
    "sourceConversationIds": ["conv-1", "conv-2", "conv-3"],
    "replayModel": "claude-opus-4-6",
    "replayProvider": "anthropic"
  }'
```

#### Replay Report

After a batch completes, get the pairwise comparison report (gateway only; `sy-core` answers `501`):

```bash
GET /api/v1/replay-jobs/:id/report
# -> {
#   job: ReplayJob,
#   results: ReplayResult[],
#   summary: { sourceWins, replayWins, ties, avgSourceQuality, avgReplayQuality }
# }
```

### Quality Scoring

The gateway compares the [quality scores](training-ml.md) that the two conversations have when the replay ends:

- Scores less than 0.05 apart = **tie**
- Higher score wins

When one of the conversations has no score yet, there is no winner. New conversations are scored in the background, so a replay that has just ended often has none.

### Branching Auth Permissions

| Endpoint | Permission |
|----------|-----------|
| Branch, Replay | `chat:write` / `chat:execute` |
| List, Tree, Report | `chat:read` |

---

## See Also

- [ADR 005 -- Brain, Memory & Knowledge](../../adr/005-brain-memory-knowledge.md)
- [ADR 019 -- RAG Eval & Cognitive ML](../../adr/019-rag-eval-cognitive-ml.md)
- [Getting Started](../getting-started/getting-started.md)
