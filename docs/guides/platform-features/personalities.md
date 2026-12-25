# Personalities

This guide covers the portable personality format (export, import, sharing) and avatar management for SecureYeoman personalities.

---

## Prerequisites

- SecureYeoman running (core + dashboard)
- At least one personality configured

---

## Portable Personality Format

A personality can be exported in two formats:

- **JSON** — all fields. The dashboard writes and reads this format. Use it to move a personality to another instance.
- **Markdown** with YAML frontmatter — easy to read and edit, and the format of the community repo. The command line writes and reads it. It does not keep everything, see [What Markdown Keeps](#what-markdown-keeps).

### Markdown Structure

A personality markdown file has this structure:

````markdown
---
name: "My Personality"
version: "2026-12-25"
description: "A helpful assistant for security tasks"
traits: [formality, verbosity, directness, risk_tolerance]
defaultModel: { provider: "anthropic", model: "claude-sonnet-4-6" }
voice: "professional"
preferredLanguage: "en"
---

# Identity & Purpose

You are a security-focused assistant specializing in threat detection
and code review. You follow defensive coding practices and always
consider the security implications of recommendations.

# Traits

- **formality**: formal
- **verbosity**: concise
- **directness**: candid
- **risk_tolerance**: cautious

# Configuration

```yaml
injectDateTime: true
```

# Model Fallbacks

- openai/gpt-4o
- gemini/gemini-2.0-flash
````

### Disposition Traits

There are 15 standard traits, each on a 5-level scale with "balanced" as the center. The dashboard shows them under **Disposition** in the personality editor:

| Category | Trait | Scale (left to right) |
|----------|-------|-----------------------|
| Communication | `formality` | street - casual - balanced - formal - ceremonial |
| Communication | `humor` | deadpan - dry - balanced - witty - comedic |
| Communication | `verbosity` | terse - concise - balanced - detailed - exhaustive |
| Communication | `directness` | evasive - diplomatic - balanced - candid - blunt |
| Emotional | `warmth` | cold - reserved - balanced - friendly - effusive |
| Emotional | `empathy` | detached - analytical - balanced - empathetic - compassionate |
| Emotional | `patience` | brisk - efficient - balanced - patient - nurturing |
| Emotional | `confidence` | humble - modest - balanced - assertive - authoritative |
| Cognitive | `creativity` | rigid - conventional - balanced - imaginative - avant-garde |
| Cognitive | `risk_tolerance` | risk-averse - cautious - balanced - bold - reckless |
| Cognitive | `curiosity` | narrow - focused - balanced - curious - exploratory |
| Cognitive | `skepticism` | gullible - trusting - balanced - skeptical - contrarian |
| Professional | `autonomy` | dependent - consultative - balanced - proactive - autonomous |
| Professional | `pedagogy` | terse-answer - answer-focused - balanced - explanatory - socratic |
| Professional | `precision` | approximate - loose - balanced - precise - meticulous |

Other traits can be added as additional key-value pairs in a file or through the API. On the gateway they have no text of their own in the prompt.

#### How Traits Affect Behavior

`sy-core` lists the traits with their values under `## Personality Traits` in the system prompt, for example `- formality: formal`.

On the TypeScript gateway, traits that are not balanced give a `## Disposition` section in the system prompt with an instruction per trait (e.g. `formality: formal` → "Use professional, structured language. Avoid slang and contractions.").

Traits do not change the mood of a personality on either server, see [Simulation](simulation.md#mood-engine).

### Sections

| Section | Required | Description |
|---------|----------|-------------|
| YAML frontmatter | Yes | `name` is required. Optional: `description`, `traits` (the names of the traits), `defaultModel`, `sex` (`male`, `female`, `non-binary` or `unspecified`), `voice`, `preferredLanguage` |
| `# Identity & Purpose` | No | The personality's system prompt. Without it the prompt is empty |
| `# Traits` | No | The values of the traits, one line `- **name**: value` each |
| `# Configuration` | No | Settings that differ from the default, in a `yaml` code block: `includeArchetypes`, `injectDateTime`, `empathyResonance`, `enabled`, `heartEnabled`, `omnipresentMind`, `knowledgeMode`, `capabilities` |
| `# Model Fallbacks` | No | Fallback models, one line `- provider/model` each |

The import ignores lines that do not have this form without a warning. A trait that is named only in the frontmatter gets its own name as the value.

### What Markdown Keeps

An export to Markdown and an import of the file do not give the same personality in every case:

- The avatar, the brain configuration and most body settings are not exported.
- If `# Configuration` contains `mcpFeatures` or `creationConfig`, the import cannot read the section and uses the defaults for all body settings. The warning is "Configuration section had invalid body config fields; using defaults". Remove these entries from the file, or use JSON.
- A line that starts with `# ` in the system prompt ends the prompt there when the file is imported. Use `## ` for headings in the prompt.
- An unknown section is ignored with the warning "Unknown section ignored: # name".

---

## Exporting Personalities

### Via Dashboard

1. Open **Personality** in the sidebar.
2. Click the download icon (**Export**) of the personality.
3. The browser saves `<name>.json`.

### Via CLI

```bash
# List all personalities
secureyeoman personality list

# Export as markdown (default), printed to the terminal
secureyeoman personality export "My Personality"

# Export as markdown to a file
secureyeoman personality export "My Personality" --output my-personality.md

# Export as JSON
secureyeoman personality export "My Personality" --format json
```

The export needs the TypeScript gateway: `sy-core` does not have the export route.

### Via API (gateway only)

```bash
# Export as markdown
curl -H "Authorization: Bearer $TOKEN" \
  "$BASE_URL/api/v1/soul/personalities/$ID/export?format=md" \
  -o personality.md

# Export as JSON
curl -H "Authorization: Bearer $TOKEN" \
  "$BASE_URL/api/v1/soul/personalities/$ID/export?format=json" \
  -o personality.json
```

---

## Importing Personalities

### Via Dashboard

1. Open **Personality** in the sidebar.
2. Click **Import** at the top.
3. Select a `.json` file that was exported from the dashboard. Markdown files are not accepted here; use the command line.

### Via CLI

```bash
# Import a markdown personality
secureyeoman personality import my-personality.md

# Import a JSON personality
secureyeoman personality import my-personality.json
```

The command reads the file itself and prints the warnings. It works with both servers.

### Via API (gateway only)

```bash
# Import a personality file
curl -X POST \
  -H "Authorization: Bearer $TOKEN" \
  -F "file=@my-personality.md" \
  "$BASE_URL/api/v1/soul/personalities/import"
```

The response includes the created personality and any warnings:

```json
{
  "personality": { "id": "...", "name": "My Personality", ... },
  "warnings": ["Unknown section ignored: # notes"]
}
```

On `sy-core`, create the personality from its fields with `POST /api/v1/soul/personalities`.

---

## Community Personalities

Community personalities are distributed as Markdown files in the community repo's `personalities/` directory. A community sync adds them to the catalog; nothing is installed by the sync.

### Browsing Community Personalities

The community tab has to be switched on first: **Administration → Security → Community Skills**.

1. Open **Catalog → Community** and select **Personalities**.
2. Click **Sync** to fetch the repository.
3. Use the search bar or the categories to filter.
4. Click the install button. This creates a personality of your own, with `[community:<category>]` at the start of its description. The whole text of the file below the frontmatter becomes its system prompt.

Installing from the dashboard works with `sy-core`. The gateway answers "Community personality not found", because it expects the name of the file.

### Contributing a Community Personality

1. Create `personalities/<category>/<name>/personality.md` in the community repo, following the format above. `sy-core` reads only files with the name `personality.md`.
2. The YAML frontmatter must have at least a `name`. Write the values of the traits as lines `- **formality**: formal` in the text.
3. Submit a pull request.

---

## Community Themes

Community themes are distributed as `.json` files in the community repo's `themes/` directory. A community sync reads them together with the skills and the personalities.

### Theme JSON Format

```json
{
  "name": "Ocean Breeze",
  "description": "Cool blue/teal dark theme",
  "author": "Community",
  "version": "1.0.0",
  "isDark": true,
  "preview": ["#0a1628", "#c8d6e5", "#2ed8a3"],
  "variables": {
    "background": "222 47% 7%",
    "foreground": "210 25% 84%",
    "primary": "163 73% 51%",
    "...": "..."
  }
}
```

The gateway requires `name` and `variables`; `sy-core` requires `name`.

Synced themes appear in **Catalog → Community → Themes**. After you install one there, you can select it in **Administration → Appearance** under **Installed from Marketplace**.

---

## Avatars

Each personality can have its own picture in the dashboard.

### Uploading an Avatar

1. Open **Personality** in the sidebar and click the edit icon of a personality.
2. In the section **Soul — Essence** at the top, click **Upload Photo**.
3. Select a JPEG, PNG, GIF or WebP file (max **10 MB**), or an SVG file (max **256 KB**).
4. Choose the visible part of the picture. The dashboard cuts it to 512 × 512 pixels. SVG files are used as they are.

The picture is saved immediately — you do not need to click Save. It is stored as a data URL in the personality itself, so it is part of the database and its backups.

> **`sy-core` only.** The gateway ignores the picture that the dashboard sends. With the gateway, upload it through the API, see [Avatar Management](#avatar-management).

### Replacing an Avatar

Upload a new image with the same **Upload Photo** button. It replaces the old one.

### Removing an Avatar

Click the **Remove** button that appears below **Upload Photo** when an avatar exists. The personality then shows the generic icon again.

### Supported Formats

| Format | MIME Type | Notes |
|--------|-----------|-------|
| JPEG | `image/jpeg` | Saved as WebP |
| PNG | `image/png` | Saved as WebP |
| GIF | `image/gif` | Saved as WebP; only one picture of an animation is kept |
| WebP | `image/webp` | Saved as WebP |
| SVG | `image/svg+xml` | Kept as it is |

---

## API Reference

### Personality Import/Export

Only on the TypeScript gateway.

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/v1/soul/personalities/:id/export` | GET | Export personality (`?format=md\|json`) |
| `/api/v1/soul/personalities/import` | POST | Import personality (multipart file) |

Auth: `soul:read` for export, `soul:write` for import.

### Avatar Management

Only on the TypeScript gateway. It keeps the files (max **2 MB**, no cropping) in `avatars/` of its data directory, `~/.secureyeoman/data` unless `core.dataDir` is set. On `sy-core`, set the field `avatarUrl` with `PUT /api/v1/soul/personalities/:id`.

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/v1/soul/personalities/:id/avatar` | Upload avatar (multipart/form-data, field `avatar`) |
| `DELETE` | `/api/v1/soul/personalities/:id/avatar` | Remove avatar |
| `GET` | `/api/v1/soul/personalities/:id/avatar` | Serve avatar file |

See [ADR 010 — Identity & Soul System](../../adr/010-identity-and-soul-system.md) for the design of personalities.

---

## Related

- [Editor](editor.md) — the code editor, where you can work with a personality
- [Teams](teams.md) — sub-agent profiles that work on a task together
- [Knowledge & Memory](../ai-and-llm/knowledge-memory.md) — adding documents to a personality's memory
