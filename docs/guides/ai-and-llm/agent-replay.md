# Agent Replay & Debugging Guide

Agent replay is meant to show how an agent reached its answer, step by step, and to compare two such traces.

> **There is nothing to replay yet.** Neither server records traces of conversations. The settings under `agentReplay` (`enabled`, `maxStepsPerTrace`, `maxToolResultLength`, `retentionDays`, `maxConcurrentReplays`) are accepted in the gateway's config file, but nothing reads them.

## What the Servers Offer

| Server | Routes under `/api/v1/agent-replay` |
|--------|--------------------------------------|
| `sy-core` | Present, over a table of traces that nothing fills |
| TypeScript gateway (released binaries, published image) | None; it answers 404 |

On `sy-core` the list of traces is therefore empty, and every request for a single trace answers 404:

```
GET  /api/v1/agent-replay/traces?limit=20&offset=0
GET  /api/v1/agent-replay/traces/:traceId
GET  /api/v1/agent-replay/traces/:traceId/summary
GET  /api/v1/agent-replay/traces/:traceId/chain
GET  /api/v1/agent-replay/diff?traceA=<id>&traceB=<id>
DELETE /api/v1/agent-replay/traces/:traceId
```

`POST /api/v1/agent-replay/traces/:traceId/replay` has no replay engine behind it in `sy-core`: it answers 404 for a trace that does not exist, and 501 for one that does.

The command `secureyeoman replay` (`list`, `show`, `summary`, `chain`, `diff`, `delete`) asks these routes and finds nothing either.

## What You Can Use Instead

- **Replay a conversation on another model.** Both servers can send the user's messages of a conversation to another model again: see [Conversation Branching & Replay](knowledge-memory.md#conversation-branching--replay).
- **Read which tools ran.** With `sy-core`, every call of a tool of the MCP service is recorded in the audit log as `mcp_tool_call`: `GET /api/v1/audit`. The gateway does not take these records; the MCP service then only writes a line to its own log.

## Related

- [Agent Eval Harness](agent-eval-harness.md) — structured scenarios
- [ADR 022](../../adr/022-agent-replay-debugging.md) — architecture decision record
