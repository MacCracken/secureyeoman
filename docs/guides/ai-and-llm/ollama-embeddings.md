# Ollama Embedding Provider Guide

Use a locally-running Ollama instance as the vector embedding provider for SecureYeoman's memory and knowledge systems — no API key, no external service, no data leaving your machine.

---

## Overview

SecureYeoman's vector memory converts text into dense embeddings, so that memories and knowledge are found by meaning and not only by their words. The embeddings can come from OpenAI, from a hoosh gateway or from a local Ollama instance.

Benefits of using Ollama as the embedding provider:

- **Privacy:** Embeddings are computed locally; no text is sent to external services.
- **No cost:** No API usage charges for embedding calls.
- **Custom models:** You can use fine-tuned embedding models you have trained yourself (see the [Training & ML Guide](./training-ml.md)).
- **Offline operation:** Works without internet access once the model is pulled.

> **This guide is about `sy-core`**, the Rust server that `Dockerfile` and `docker-compose.yml` in this repository build. The TypeScript gateway, which the released binaries and the published container image contain, can use Ollama too, but is set up in the section [`brain.vector`](../../configuration.md) of its configuration file (`enabled: true`, `provider: api`, `api.provider: ollama`) and needs a Qdrant or Chroma server, or AGNOS, for the vectors.

---

## Prerequisites

1. **Install Ollama.** Download and install from [ollama.com](https://ollama.com) or via your package manager.

2. **Pull an embedding model.** The index holds vectors with 384 numbers, so the model must produce 384 dimensions. `all-minilm` does:

   ```bash
   ollama pull all-minilm
   ```

   Verify it is available:

   ```bash
   ollama list
   ```

3. **Ensure Ollama is running.** Ollama starts automatically on most platforms after installation. You can verify it is reachable:

   ```bash
   curl http://localhost:11434/api/tags
   ```

   A JSON response listing your models confirms it is running.

---

## Configuration

The embedding provider is chosen from environment variables when `sy-core` starts. The dashboard has no setting for it.

```bash
OLLAMA_HOST=http://localhost:11434
```

With `docker-compose.yml`, put them into `.env.dev`; inside the container, Ollama on the host is `http://host.docker.internal:11434`.

| Variable | Description |
|---|---|
| `OLLAMA_HOST` or `OLLAMA_URL` | Base URL of the Ollama instance. Setting one of them selects Ollama |
| `OLLAMA_EMBED_MODEL` | The Ollama model for embeddings. Default: `all-minilm` |

The first provider that is configured wins: `OPENAI_API_KEY`, then `OLLAMA_HOST` / `OLLAMA_URL`, then `HOOSH_URL` / `AGNOS_GATEWAY_URL`. If `OPENAI_API_KEY` is set, embeddings go to OpenAI even when Ollama is configured. `EMBEDDING_MODEL` picks the OpenAI model; the default is `text-embedding-3-small`. `sy-core` asks the `text-embedding-3` models for vectors of the width of the index; `text-embedding-ada-002` cannot do that and does not fit.

Restart `sy-core`. New memories and knowledge entries are indexed when they are stored. For those that exist already, open **Agents → Vector Memory** (`/agents`) and click **Reindex**, or call the API:

```bash
curl -X POST http://127.0.0.1:18789/api/v1/brain/reindex \
  -H "Authorization: Bearer <token>"
# {"message":"Reindexing started","memoriesCount":120,"knowledgeCount":45}
```

The work goes on in the background. It covers the entries that have no vector yet.

---

## Supported Models

The vector columns of the database are 384 wide. A model with another width cannot index anything; memories are then found by their words only.

| Model | Dimensions | Fits |
|---|---|---|
| `all-minilm` | 384 | Yes |
| `nomic-embed-text` | 768 | No |
| `mxbai-embed-large` | 1024 | No |
| `snowflake-arctic-embed`, `bge-m3` | 1024 | No |

---

## Using Custom (Fine-Tuned) Models

If you have trained a custom embedding model using sentence-transformers (see the [Training & ML Guide](./training-ml.md)), you can convert and serve it via Ollama. Start from a base model with 384 dimensions, such as `sentence-transformers/all-MiniLM-L6-v2`.

### Convert to GGUF

Use `llama.cpp`'s conversion script:

```bash
python convert_hf_to_gguf.py ./my-embedding-model \
  --outfile my-embedding-model.gguf \
  --outtype f16
```

### Create an Ollama Modelfile

```
# EmbeddingModelfile
FROM ./my-embedding-model.gguf
```

### Register with Ollama

```bash
ollama create my-embedding-model -f EmbeddingModelfile
```

### Set in SecureYeoman

Set `OLLAMA_EMBED_MODEL=my-embedding-model` and restart `sy-core`.

---

## API Reference

`sy-core` calls Ollama's `/api/embed` endpoint (Ollama 0.1.26 or later) for the texts to be indexed or searched.

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/v1/brain/search/similar?query=` | Search by meaning only |
| `GET` | `/api/v1/brain/search?q=` | Search memories by meaning and by words together |
| `POST` | `/api/v1/brain/reindex` | Embed the entries that have no vector |

---

## Troubleshooting

### Ollama is not reachable

`/api/v1/brain/search/similar` and `/api/v1/brain/reindex` answer `503` with `Semantic search is not available`, and the log of `sy-core` says `entry not indexed`.

**Check:** Is Ollama running?

```bash
ollama serve
# or on macOS/Linux with launchd/systemd, restart the service
```

**Check:** Is the base URL correct? If `sy-core` runs inside Docker, `localhost` from the container's perspective is the container itself, not the host. Use your host's Docker bridge IP (commonly `172.17.0.1`) or `host.docker.internal`, which `docker-compose.yml` maps to the host.

```
http://host.docker.internal:11434
```

### Model not found

Embedding calls fail with a `model not found` or `404` error.

**Fix:** Pull the model:

```bash
ollama pull all-minilm
```

Then verify it appears in the list:

```bash
ollama list
```

### Dimension mismatch

`Reindex` answers `503` and names an expected width of 384. The model produces vectors of another width.

**Fix:** Set `OLLAMA_EMBED_MODEL` to a model with 384 dimensions and restart.

If you switch between two models that both have 384 dimensions, existing vectors stay as they are; **Reindex** only adds missing ones.

### Slow embedding performance

If embedding calls are taking more than a few seconds per request, the model is probably running on CPU. `ollama ps` shows during a request whether it uses your GPU.
