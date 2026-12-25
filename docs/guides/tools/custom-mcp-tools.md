# Custom MCP Tools

This guide explains how to add new tools to SecureYeoman's MCP (Model Context Protocol) service so the AI can call them. You need the source code of SecureYeoman for it.

> The chat of the gateway (the released binaries, the published container image) offers MCP tools to the model. The chat of `sy-core` does not call tools yet. Other MCP clients that connect to the MCP service can use the tools with either server.

---

## Architecture Overview

```
AI → gateway (packages/core/) → MCP service (packages/mcp/) → REST API of the server
```

- **`packages/mcp/src/tools/`** — tool registration functions, one file per domain
- **`packages/mcp/src/tools/index.ts`** — wires all `register*Tools()` calls together
- **`packages/mcp/src/tools/tool-utils.ts`** — `wrapToolHandler()` middleware (rate limit → validate → audit → redact)
- **`packages/core/src/mcp/tool-switches.ts`** — the switches that turn groups of tools on and off

At startup the MCP service sends core every tool it has registered, with its description and the JSON schema of its arguments. The gateway offers the tools of that list to the AI, so a registered tool needs no further entry anywhere.

---

## Step 1 — Create a Tool File

Create `packages/mcp/src/tools/my-tools.ts`:

```typescript
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { CoreApiClient } from '../core-client.js';
import type { ToolMiddleware } from './index.js';
import { wrapToolHandler } from './tool-utils.js';

export function registerMyTools(
  server: McpServer,
  client: CoreApiClient,
  middleware: ToolMiddleware
): void {
  server.tool(
    'my_greet',
    'Greet a user by name',
    {
      name: z.string().describe('The name to greet'),
      formal: z.boolean().optional().describe('Use formal greeting'),
    },
    wrapToolHandler('my_greet', middleware, async ({ name, formal }) => {
      const greeting = formal ? `Good day, ${name}.` : `Hey ${name}!`;
      return {
        content: [{ type: 'text', text: greeting }],
      };
    })
  );

  server.tool(
    'my_fetch_data',
    'Fetch data from the core API',
    {
      id: z.string().describe('Record ID to fetch'),
    },
    wrapToolHandler('my_fetch_data', middleware, async ({ id }) => {
      // Call the REST API via the injected client. It signs in with the role `service`,
      // which may only use some routes.
      const data = await client.get<{ record: unknown }>(`/api/v1/my-resource/${id}`);
      return {
        content: [{ type: 'text', text: JSON.stringify(data.record, null, 2) }],
      };
    })
  );
}
```

### `wrapToolHandler` middleware chain

Every tool handler wrapped by `wrapToolHandler` automatically gets:

1. **Rate limit check** — rejects the call if the tool's rate limit is exceeded (`MCP_RATE_LIMIT_PER_TOOL`, 30 calls per second by default)
2. **Input validation** — blocks inputs that match injection patterns
3. **Audit logging** — sends a record of the call (tool, arguments, duration, success) to the audit log of the server. `sy-core` stores it; the gateway has no route for it, so the MCP service only writes a line to its own log there
4. **Secret redaction** — strips secret-looking strings from the response before it reaches the AI

---

## Step 2 — Register in `index.ts`

Add your import and call to `packages/mcp/src/tools/index.ts`:

```typescript
import { registerMyTools } from './my-tools.js';

// Inside registerAllTools():
registerMyTools(server, client, middleware);
```

---

## Step 3 — Rebuild and Restart

```bash
# Rebuild only the MCP container
docker compose --env-file .env.dev --profile mcp build sy-mcp && \
docker compose --env-file .env.dev --profile mcp up -d sy-mcp
```

For binary builds:
```bash
npm run build:binary:dev
```

---

## Step 4 — Verify

Check that the tool appears in the AI's tool list:

```bash
curl -H "Authorization: Bearer <jwt>" \
  https://your-instance/api/v1/mcp/tools | jq '.tools[] | select(.name | startswith("my_"))'
```

Test the tool by asking the AI to use it in conversation, or call it directly. `serverId` is the ID of the MCP service; each tool of the list above carries it as `serverId`:

```bash
curl -X POST https://your-instance/api/v1/mcp/tools/call \
  -H "Authorization: Bearer <jwt>" \
  -H "Content-Type: application/json" \
  -d '{ "serverId": "<server-id>", "toolName": "my_greet", "args": { "name": "Alice" } }'
```

The answer has the form `{ "result": ... }`. `sy-core` answers `501` to this route.

---

## Feature Gating (Optional)

The switches live in one table, `TOOL_SWITCHES` in `packages/core/src/mcp/tool-switches.ts`. A tool is offered to a model, and runs, only while every switch that holds it is on: the operator's in the MCP settings, and the one of the personality. A tool that is in no row is always on.

To make your tools opt-in, add a switch:

1. **`packages/core/src/mcp/storage.ts`** — the operator's switch. Add it to the interface `McpFeatureConfig` and, with its default, to `MCP_CONFIG_DEFAULTS`:

   ```typescript
   exposeMyTools: boolean; // in McpFeatureConfig
   exposeMyTools: false, // in MCP_CONFIG_DEFAULTS
   ```

2. **`packages/shared/src/types/soul.ts`** — the switch of a personality, in `McpFeaturesSchema`. Leave it out if the operator alone shall decide:

   ```typescript
   exposeMyTools: z.boolean().default(false),
   ```

3. **`packages/core/src/mcp/tool-switches.ts`** — a row in `TOOL_SWITCHES`: the names of the tools, the operator's switch, and the one of the personality if there is one:

   ```typescript
   [/^my_/, 'exposeMyTools', 'exposeMyTools'],
   ```

The register function stays without a check. Set the operator's switch with `PATCH /api/v1/mcp/config` and `{ "exposeMyTools": true }`, the one of a personality in its `body.mcpFeatures`. The dashboard shows only switches that its own code knows.

---

## CoreApiClient Helper Methods

The `CoreApiClient` provides typed helpers for common HTTP verbs against the core API:

| Method | Signature |
|--------|-----------|
| `get` | `client.get<T>(path: string, query?: Record<string, string>): Promise<T>` |
| `post` | `client.post<T>(path: string, body?: unknown, options?: { timeoutMs?: number }): Promise<T>` |
| `put` | `client.put<T>(path: string, body?: unknown): Promise<T>` |
| `delete` | `client.delete<T>(path: string, query?: Record<string, string>): Promise<T>` |

The client automatically adds the token of the service. Do not construct `fetch` calls directly — use the client to ensure auth tokens are included.

---

## Tool Result Format

All tool handlers must return an object conforming to `ToolResult`:

```typescript
interface ToolResult {
  content: ToolContent[];
  isError?: boolean;
}

type ToolContent =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: 'resource'; resource: { uri: string; mimeType: string; blob: string } };
```

For errors, set `isError: true` — this signals to the AI that the tool call failed and includes the error message in the content:

```typescript
return {
  content: [{ type: 'text', text: `Failed to fetch record: ${err.message}` }],
  isError: true,
};
```

For structured data, JSON-encode it into the `text` field. The AI receives the text; the gateway cuts it after 16,000 characters. Binary data belongs in `image` or `resource`, never as base64 in a text.

---

## Testing

Create `packages/mcp/src/tools/my-tools.test.ts`:

```typescript
import { describe, it, expect, vi } from 'vitest';
import { registerMyTools } from './my-tools.js';

const mockServer = { tool: vi.fn() };
const mockClient = { get: vi.fn() };
const mockMiddleware = {
  rateLimiter: { check: vi.fn().mockReturnValue({ allowed: true }) },
  inputValidator: { validate: vi.fn().mockReturnValue({ blocked: false }) },
  auditLogger: { wrap: vi.fn().mockImplementation((_n, _a, fn) => fn()) },
  secretRedactor: { redact: vi.fn().mockImplementation((r) => r) },
};

describe('my-tools', () => {
  it('registers my_greet and my_fetch_data', () => {
    registerMyTools(mockServer as any, mockClient as any, mockMiddleware as any);
    expect(mockServer.tool).toHaveBeenCalledWith('my_greet', expect.any(String), expect.any(Object), expect.any(Function));
    expect(mockServer.tool).toHaveBeenCalledWith('my_fetch_data', expect.any(String), expect.any(Object), expect.any(Function));
  });

  it('my_greet returns informal greeting', async () => {
    registerMyTools(mockServer as any, mockClient as any, mockMiddleware as any);
    const handler = mockServer.tool.mock.calls.find(c => c[0] === 'my_greet')?.[3];
    const result = await handler({ name: 'Alice' });
    expect(result.content[0].text).toBe('Hey Alice!');
  });
});
```

Run tests:
```bash
npm run test -w @secureyeoman/mcp -- run my-tools
```

---

## Common Pitfalls

| Problem | Cause | Fix |
|---------|-------|-----|
| "Tool not found" error | `register*Tools()` is not called in `index.ts` | Call it and restart the MCP service |
| Tool is in the list, but the AI does not use it | A row of `TOOL_SWITCHES` holds it and one of its switches is off, or `Enable MCP connections` is off for the personality | Turn the switches on |
| Tool not appearing after rebuild | The MCP service sends its tools only when it starts | Restart the MCP service |
| Rate limit error on many calls | `MCP_RATE_LIMIT_PER_TOOL` is too low for the tool | Raise it for the MCP service |
| Secret values appearing in AI output | Response not going through `wrapToolHandler` | Always use `wrapToolHandler` — never register raw handlers |
