# Unified Editor Guide

The **Editor** (`/editor`) is SecureYeoman's development workspace -- Monaco code editor, AI chat, terminal, Git, memory, model switching, and agent world, all in one page. The sidebar shows the entry **Editor** when **Code Editor** is switched on under **Administration -> Security**, see [Security Policy Flags](#security-policy-flags). It is greyed out until an AI provider is set up.

The editor runs commands on the server. `sy-core` has no sandbox to run them in, so these parts work only with the TypeScript gateway:

| Part | Gateway | `sy-core` |
|---|---|---|
| Code editor, chat, model selector, Agent World | Yes | Yes |
| Terminal, file explorer, Git tab | Yes, together at most 10 commands a minute | "Not available: this server has no sandbox to run commands in." |
| Search and replace in files | Yes, for the role `admin` | Not available |
| **Run** button | Not yet, see [Running Code](#running-code) | Not available |
| Terminal and Git Panel on the canvas | Yes, in the folder the gateway runs in, see [Terminal Widget](#terminal-widget) | Not available |
| [Notebook Mode](#notebook-mode----long-context-windowing) | Yes | The setting is stored, but not used |

For the infinite-canvas widget desktop, see the [Canvas Workspace](#canvas-workspace) section below (`/editor/advanced`).

For long-context knowledge grounding, see the [Notebook Mode](#notebook-mode----long-context-windowing) section below.

---

## Layout

```
+-----------------------------------------------------------------+
| Toolbar: file tabs ... [Run] [Send to Chat] [Mem] [CPU] [Git]   |
|          [Chat] [World]                                         |
+-------------------------------+---------------------------------+
| Explorer | Monaco editor      |  Chat panel                     |
| (Folder  | (file tabs,        |  (AI stream, tool calls,        |
|  icon)   |  split view)       |   thinking blocks)              |
|          |                    |                                 |
|          |                    |  Personality selector           |
|          |                    |  Voice / push-to-talk           |
+-------------------------------+---------------------------------+
| [Terminal] [Sessions] [History] [Git] | Agent World (optional)  |
+-----------------------------------------------------------------+
```

---

## Toolbar

| Button | Action |
|---|---|
| **Folder icon** | Shows or hides the file explorer |
| **Search icon** | Opens the command palette |
| **Gear icon** | Font size, tab size, minimap, word wrap, line numbers |
| **Keyboard icon** | Shows the keyboard shortcuts and lets you change them |
| **Split icon** | Shows the file a second time beside the editor, read-only |
| **Run** | Is meant to run the selected code, or the whole file. Not available yet, see [Running Code](#running-code) |
| **Send to Chat** | Puts the selected code, or the whole file, into the chat input |
| **Mem** | Turns memory for this page on or off, see [Memory Toggle](#memory-toggle) |
| **CPU / model name** | Opens the model selector |
| **Git** | Shows the Git tab of the bottom panel |
| **Chat** | Shows or hides the chat panel |
| **World** | Shows or hides the Agent World panel |

---

## Monaco Editor

The left pane is a full Monaco instance with:

- **Multi-file tabs** -- open several files; x closes a tab, a double-click on its name renames it; a dot marks unsaved text
- **Split view** -- a second, read-only view of the same file
- **Language detection** -- syntax highlighting by file extension; completion and error marks for TypeScript, JavaScript, JSON, CSS and HTML
- **AI suggestions** -- half a second after you stop typing, the text around the cursor is sent to the model and its suggestion appears as grey text; **Tab** accepts it. There is no switch for this on the page; set `editor:inlineCompletion` to `false` in the local storage of the browser to turn it off
- **File explorer** -- the folder is in the field at the top; type another one and press Enter. Right-click an entry to rename or delete it, or to create a file or folder in it
- **Search in files** -- `Ctrl+Shift+F` searches the folder of the explorer and can replace the matches in the files you select

The editor starts in `/tmp`. The folders it can open are the ones under [Terminal](#terminal).

Files opened from the explorer are not written back. **Save** (`Ctrl+S`) downloads the text to your computer. Unsaved tabs are lost when you leave the page.

### Running Code

The **Run** button does not work yet with either server. The gateway answers "Command is not allowed for security reasons", because the button sends the code in a form that the terminal does not allow. `sy-core` cannot run commands at all.

---

## AI Chat Panel

The right panel is a full AI chat stream:

- **Personality selector** -- switch personalities at any time. A personality with a default model of its own answers with that model
- **Streaming responses** -- token-by-token output with thinking blocks and the names of the tools in use
- **Insert at Cursor** -- puts the first code block of an answer into the editor
- **Watch** -- the eye button next to the input, shown for personalities with the capability **Vision**. It is meant to give the AI the output of the terminal. It has no effect yet: the gateway ignores the text, and `sy-core` has no terminal
- **Voice input** -- the microphone button, if the browser supports it, transcribes speech and reads the answers aloud; push-to-talk with `Ctrl+Shift+V`
- **Memory** -- the answers use the memories and the knowledge of the personality, unless [Mem](#memory-toggle) is off

---

## Memory Toggle

Click **Mem** (the brain icon) in the toolbar. It is on by default.

When **on** (highlighted):
- After each command in the terminal, the command and its output are saved as an episodic memory: `"Command: <cmd>\nOutput: <output>"`
- Saved via `POST /api/v1/brain/memories` with `type: 'episodic'`, `source: 'workspace'`, `importance: 0.5`
- The memory has no owner, whichever personality is selected. On the gateway, only personalities with [Omnipresent Mind](../ai-and-llm/knowledge-memory.md#omnipresent-mind-shared-pool) recall such memories
- The chat on this page uses memories and knowledge

When **off**: commands are not saved, and the chat on this page answers without memories and knowledge.

The browser remembers the choice (`editor:memoryEnabled` in the local storage).

> Leave it on while you explore and want the AI to recall what you ran. Turn it off for commands whose output you do not want in the memory.

---

## Model Selector (CPU)

The CPU icon in the toolbar shows the model in use. Click it to open the list:

- Lists the AI providers that are set up, with their models and prices
- Click a model to switch immediately (calls `POST /api/v1/model/switch`). This changes the model for all chats, not only for the editor
- A personality with a default model of its own keeps using that one, whatever you choose here; the list says so
- For Ollama, you can download and remove models here

API keys are set under **Administration -> Secrets**, see [AI Providers](../ai-and-llm/ai-providers.md).

---

## Agent World Panel

Click **World** (the globe icon) to show or hide the Agent World panel. It sits to the right of the terminal and shows up to eight personalities.

| Control | Description |
|---|---|
| **Grid** | One small card per personality, with an animated figure and its state |
| **Map** | The rooms Workspace, Meeting Room, Break Room and Server Room with the personalities in them |
| **Large** | The same rooms with full cards |
| **x** | Closes the panel |

The panel is the same as the Agent World card of Mission Control. Click a personality to open it for editing; with unsaved tabs, the page asks first.

State persists in `localStorage`:
- `editor:showWorld` -- `'true'` / `'false'`
- `world:viewMode` -- `'grid'` / `'map'` / `'large'`

---

## Terminal

The **Terminal** tab of the bottom panel has up to 4 terminals side by side. It works only with the gateway.

| Action | How |
|---|---|
| New terminal | Click **+** in the tab bar (up to 4) |
| Close terminal | Click **x** on the tab |

It is not a full shell. Each command runs on its own, and always in `/tmp`; `cd` has no effect on the next command. The gateway also limits what can run:

- No chaining, redirection or substitution: `;`, `&`, `>`, `<`, `` ` ``, `$(...)` and `${...}` are refused. A pipe may only lead to `grep`, `head`, `tail`, `wc`, `sort`, `uniq`, `less`, `more`, `cat`, `cut` or `tr`
- Some dangerous commands are refused, for example `shutdown` or `rm -rf /`
- The folder must be `/home`, `/tmp`, `/var/tmp`, the folder the server runs in, or a folder below one of these
- A command is stopped after 30 seconds, and its output may be at most 1 MB
- At most 10 commands a minute from one address. The file explorer and the Git tab count too

Commands run with the rights of the server process, not in a sandbox. They need the permission to execute (`execution:execute`), which the roles `admin` and `operator` have. When **Code Execution** is off under **Administration -> Security**, every command is refused.

When **Mem** is on, each command is saved with its output to the memory.

---

## Git Tab

The **Git** tab shows the branch, the changed files, the diff and the last commits of the folder set in the file explorer. You can stage and unstage files and commit; **Generate** lets the AI write the commit message from the staged changes.

The tab asks the server for new data every 10 seconds, with several commands each time. After a short while this is more than the 10 commands a minute that the gateway allows; the tab then shows "Rate limit exceeded" until the minute is over.

---

## Sessions & History Panels

| Tab | Contents |
|---|---|
| **Sessions** | Sessions of code execution (runtime, status, last activity). End a session with the bin button |
| **History** | The last 50 code executions: exit code, duration, output. Can be filtered by session |

They list code that was run through the execution API (`POST /api/v1/execution/run`), not the commands of the terminal. As long as code execution is switched off, both show "Code Execution Not Enabled". `sy-core` does not run code; it only shows what is in the database.

---

## Keyboard Shortcuts

| Shortcut | Action |
|---|---|
| `Enter` (in terminal) | Run command |
| `Ctrl+K` | Command palette |
| `Ctrl+S` | Download the file |
| `Ctrl+Shift+N` | New file |
| `Ctrl+W` | Close tab |
| `Ctrl+B` | Show or hide the explorer |
| `Ctrl+Shift+F` | Search in files |
| `Ctrl+\` | Split view |
| `Ctrl+Shift+C` | Show or hide the chat |
| `Ctrl+Shift+G` | Git tab |
| `` Ctrl+` `` | Terminal tab |
| `Ctrl+,` | Editor settings |
| `Ctrl+Shift+T` | Add the selected code to the training data |

All except `Enter`, `Ctrl+Shift+F` and `Ctrl+Shift+T` can be changed with the keyboard icon in the toolbar. The changes are kept in this browser.

---

## Security Policy Flags

| Flag | Switch under **Administration -> Security** | Effect on Editor |
|---|---|---|
| `allowCodeEditor` | **Code Editor** | Shows **Editor** in the sidebar. Off by default. The page itself also opens without it by its address |
| `allowAdvancedEditor` | **Advanced Editor Mode** | `/editor` shows the Canvas workspace instead |
| `allowExecution` | **Code Execution** | Enables the Sessions and History tabs. When it is off, the gateway runs no commands either: the terminal, the file explorer and the Git tab do not work |

---

---

# Canvas Workspace

The **Canvas Workspace** (`/editor/advanced`) is an infinite desktop where you compose your own development control room from draggable, resizable widget windows. Put code editors, chats, a whiteboard, workflow runs and cards of Mission Control next to each other. The layout is kept in the browser between sessions.

---

## Getting Started

The editor has no button for it. Open the address `/editor/advanced`, or switch on **Advanced Editor Mode** under **Administration -> Security**: then the sidebar entry **Editor** opens the canvas.

The canvas opens with an empty workspace. Use **Add Widget** in the top toolbar to open the widget catalog, or choose a preset from the **Layouts** menu.

---

## Canvas Toolbar

```
[Canvas]  [+ Add Widget]  [Layouts v]  ─────────────  [Save]  [Basic Editor]
```

| Button | Action |
|---|---|
| **Add Widget** | Opens the widget catalog drawer |
| **Layouts** | Loads a preset (**Dev**, **Ops**, **Chat**) or a saved layout, saves the current one under a name, exports it to or imports it from a JSON file |
| **Save** | Manually saves layout to browser storage |
| **Basic Editor** | Goes to `/editor`. With **Advanced Editor Mode** on, that is the canvas again |

---

## Widget Catalog

Click **Add Widget** to open a slide-in drawer. Widgets are grouped by category:

### Development Tools

| Widget | Description |
|---|---|
| **Terminal** | Runs commands on the server (gateway only), see [Terminal Widget](#terminal-widget) |
| **Code Editor** | Monaco editor. The file path only chooses the syntax highlighting: no file is opened or saved, and the text is lost when the page is reloaded |
| **Pinned Output** | Read-only copy of the output of a terminal command. It is filled by **Pin Output** in the terminal |
| **Excalidraw** | Whiteboard with the views Draw, JSON and SVG. The drawing is kept with the layout |

### AI & Agents

| Widget | Description |
|---|---|
| **Agent World** | Live ASCII view of what the personalities are doing |
| **The Entity** | An animation |
| **Chat** | Chat with the default personality |
| **Task Kanban** | Tasks in the columns Planning, Executing, Validating, Done and Failed |

### Monitoring

| Widget | Description |
|---|---|
| **Training Live** | Throughput and agreement of a running distillation (gateway only), and a "Score Now" button for the quality of conversations. The loss chart stays empty: no server sends loss values |
| **Mission Card** | Any card of Mission Control, for example Active Tasks, Resource Monitoring, Security Events or Audit Stream |

### Pipelines

| Widget | Description |
|---|---|
| **Git Panel** | Changed files, diff and last commits of the folder the gateway runs in, and buttons to stage all files and to commit (gateway only) |
| **Pipeline Viewer** | The steps of a workflow run and their state; choose one of the 20 most recent runs. It is updated while the run is active |
| **CI/CD Monitor** | Does not work yet: its request is refused by the gateway, and `sy-core` cannot call MCP tools |

The catalog also lists **Advanced Training**, **Hyperparam Search**, **Batch Inference**, **TEE Status** and **Continual Learning**. These widgets show only their name.

---

## Working with Widgets

### Window Chrome

Each widget has a **title bar** that provides:
- **Drag**: click and drag the title bar to reposition
- **Rename**: double-click the title text to edit inline. The new title is lost when the page is reloaded
- **Minimize**: hides the content; click again to show it
- **Fullscreen**: opens the widget over the full window; click the button again to return
- **Close** (x): removes the widget from the canvas

### Resize

Click a widget to select it, then drag any edge or corner. The `Delete` key removes the selected widget.

### Panning and Zooming the Canvas

| Action | How |
|---|---|
| Pan | Drag the empty canvas |
| Zoom | Scroll wheel, or + and - in the controls (bottom-left) |
| Fit view | Fit button in the controls |

### Keyboard Shortcuts

| Shortcut (`Cmd` on a Mac) | Action |
|---|---|
| `Ctrl+1` to `Ctrl+9` | Select a widget by its position |
| `Ctrl+N` | Open or close the widget catalog |
| `Ctrl+W` | Close the selected widget |
| `Ctrl+S` | Save the layout |

---

## Terminal Widget

The terminal widget starts in the folder the gateway runs in. The rules and limits of the [Terminal](#terminal) apply, but here `cd` works: the next command runs in the new folder. If there are [worktrees](#git-worktrees), a list above the output lets you change to one. **Pin Output** below an answer puts a copy of it on the canvas.

The Git Panel always works in the folder the gateway runs in, so that folder has to be a git repository. It asks for the changed files every 10 seconds, which counts towards the 10 commands a minute.

With `sy-core`, both show that the server has no sandbox to run commands in.

---

## Git Worktrees

A git worktree is a second working copy of a repository with its own branch. The gateway can create and remove them through the API; the dashboard has no form for it, and `sy-core` answers `501`. The folder in which the gateway runs must be a git repository.

```bash
curl -X POST http://localhost:18789/api/v1/terminal/worktrees \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"feature-auth"}'
```

Worktrees are created at `.worktrees/<name>/` in that folder, on a new branch of the same name. Names may have letters, digits, `-` and `_`.

```
GET    /api/v1/terminal/worktrees        -> { worktrees: WorktreeInfo[] }
POST   /api/v1/terminal/worktrees        -> WorktreeInfo (201)
DELETE /api/v1/terminal/worktrees/:id   -> 204
```

> **Warning**: `DELETE` removes the worktree with everything that is not committed, and also deletes its branch.

---

## Canvas Layout Persistence

Your canvas layout is **auto-saved to browser local storage** one second after the last change of a widget. It is also saved when you click **Save** in the toolbar.

The layout includes:
- Widget positions, sizes, and settings
- Viewport position and zoom level

Minimized widgets and changed titles are not saved. The layout stays in this browser. To take it to another one, use **Export as JSON** and **Import from JSON** in the **Layouts** menu.

To reset the layout, open your browser's DevTools -> Application -> Local Storage -> delete `canvas:workspace`. Layouts saved under a name are in `canvas:layouts`.

---

## Canvas API Reference

Both routes exist only on the gateway; `sy-core` answers `501`.

### Tech Stack Detection

```
GET /api/v1/terminal/tech-stack?cwd=/path/to/project
```

Response:
```json
{
  "stacks": ["node", "docker", "git", "common"],
  "allowedCommands": ["ls", "cat", "head", "...", "npm", "npx", "node", "...", "docker", "docker-compose", "docker compose", "git"]
}
```

The answer is a suggestion; the server does not limit commands to this list. Without `cwd`, it looks at the folder the server runs in; a relative `cwd` starts there.

### Terminal Execute (with allowlist)

```
POST /api/v1/terminal/execute
{
  "command": "make build",
  "cwd": "/tmp/project",
  "allowedCommands": ["npm", "node", "git", "ls"]
}
```

`allowedCommands` is optional. When it is given and the command is not in it, the answer is:
```json
HTTP 403
{ "error": "Forbidden", "message": "Command blocked: make is not in allowed set for this workspace", "statusCode": 403 }
```

Otherwise the command runs under the rules in [Terminal](#terminal), and the answer is `{ output, error, exitCode, cwd }`. A command that fails also answers `200`, with an `exitCode` other than 0.

---

## Canvas Troubleshooting

**Widget disappeared after closing**: Widgets are permanently removed when closed. Re-add from the catalog.

**Canvas feels sluggish with many widgets**: Close widgets you're not actively using (they can be re-added). Each widget asks the server for its own data.

---

---

# Notebook Mode -- Long Context Windowing

> [ADR 007 — Dashboard & Editor](../../adr/007-dashboard-and-editor.md) | NotebookLM-style source grounding

Notebook Mode puts the documents of your knowledge base into the prompt as a whole, instead of searching for the passages that fit the question. Think of it as the AI reading all your notes before answering, rather than looking up snippets.

> **Gateway only.** `sy-core` stores the setting, but always works like **RAG**.

---

## RAG vs Notebook Mode

| Mode | Mechanism | Best for |
|------|-----------|----------|
| **RAG** (default) | Up to 5 knowledge entries and 5 memories that contain words of your message | Large knowledge bases; short prompts |
| **Notebook** | All documents in the prompt | Small knowledge bases; questions across several documents |
| **Hybrid** | Notebook if the documents fit the budget, otherwise RAG | Knowledge bases that grow |

### The "Flashlight" Problem with RAG

RAG gives the AI only a few passages. If the answer needs information from many documents, or your message does not contain the words of the right passages, something important can be missing.

In Notebook Mode this cannot happen, as long as all documents fit the token budget.

---

## Enabling Notebook Mode

### Per Personality

Open a personality for editing under **Personality** -> **Brain - Intellect** -> **Knowledge Retrieval Mode**.

Choose one of:
- **RAG** -- default
- **Notebook** -- all documents in every message
- **Hybrid** -- all documents if they fit, RAG otherwise

### Token Budget

Notebook Mode uses up to **65% of the model's context window** for the documents. The rest is for the system prompt, tools, and conversation.

| Default model of the personality | Context Window | Notebook Budget |
|-------|---------------|-----------------|
| Claude Opus 5.6, Sonnet 5.6, Haiku 5.5 | 1,000,000 | 650,000 tokens |
| Gemini 2.0 Flash, Gemini 3 Flash | 1,000,000 | 650,000 tokens |
| Claude Haiku 4.5 | 200,000 | 130,000 tokens |
| GPT-4o | 128,000 | 83,200 tokens |
| None, or a model the gateway does not know, such as most Ollama models | 8,192 | 5,324 tokens |

> **Set a default model.** The gateway looks only at the default model of the personality. A personality without one gets the small budget of the last row, whatever model answers.

To set the budget yourself, switch on **Override token budget** below the mode (10,000 to 900,000 tokens).

---

## Source Grounding

When Notebook Mode is active, the system prompt is extended with a `[NOTEBOOK — SOURCE LIBRARY]` block with the title and full text of every document. The AI is instructed to:

1. Prioritise the source documents over its general training
2. Cite the source document by its title
3. Say clearly when a question cannot be answered from the sources

---

## Source Guide

Every time a document is ingested, the gateway writes a **Source Guide** -- a list of the documents, stored as an entry of the knowledge base:

```
KNOWLEDGE BASE OVERVIEW -- 3 documents, 47 total chunks

- "API Design Spec" (pdf): 18 chunks
- "Architecture RFC" (md): 22 chunks
- "Meeting Notes Q1" (txt): 7 chunks
```

In RAG mode the guide is found like every other entry: when it contains a word of your message. There is only one guide. It lists the documents of the personality for which a document was ingested last, or all documents if it was ingested for no personality. Deleting a document does not update it.

---

## Hybrid Mode Behaviour

Hybrid Mode works as follows:

1. Load the documents and estimate their number of tokens
2. If they fit the budget -> use Notebook mode (all documents)
3. If they do not -> fall back to RAG

---

## How Large Is the Knowledge Base?

The dashboard does not show the number of tokens. For an estimate, open **Agents -> Vector Memory -> Documents -> Health**: it shows the number of documents and chunks. A chunk has at most about 800 tokens.

---

## Programmatic Usage

The mode is set per personality, in `body.knowledgeMode` (`rag`, `notebook` or `hybrid`) and `body.notebookTokenBudget`. There is no route that returns the assembled documents, and none that writes the Source Guide. The MCP tools search the knowledge base; they do not load it as a whole.

---

## Notebook Limitations

- **Token budget**: If the documents exceed the budget, **Notebook** loads as many as fit, the smallest first, and tells the AI how many were left out. If not even one fits, it works like RAG. **Hybrid** goes to RAG at once.
- **Cost**: Notebook Mode sends the documents with every message, which can significantly increase token usage and cost.
- **Oversized documents**: Text without sentence or paragraph boundaries is split into pieces of at most 3,200 characters.
- **Memory switch**: In the chat of the editor, Notebook Mode is off while [Mem](#memory-toggle) is off.

---

## Notebook Troubleshooting

**Notebook Mode not activating**
- Check that the server is the gateway; `sy-core` always uses RAG
- Check the personality's Knowledge Retrieval Mode (default is RAG)
- Check that the personality has a default model, or override the token budget (see [Token Budget](#token-budget))
- In Hybrid mode, if the budget is exceeded, it silently falls back to RAG

**Source Guide not updating**
- It is written after a document has been ingested, not after one has been deleted

**A document is missing**
- Only documents with `status: 'ready'` are included. Check `GET /api/v1/brain/documents` for the status and `errorMessage` of the others

---

## Related

- [Knowledge & Memory](../ai-and-llm/knowledge-memory.md) -- document ingestion, RAG retrieval, MCP tools
- [ADR 007 — Dashboard & Editor](../../adr/007-dashboard-and-editor.md)
