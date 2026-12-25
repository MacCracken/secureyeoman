# WebSocket API Reference

> Real-time communication for SecureYeoman dashboard and clients

SecureYeoman has two servers: **sy-core**, which `docker-compose.yml` builds, and **the gateway**, which the released binaries contain (see the [REST API](rest-api.md#two-servers)). Both have the same three WebSocket paths. What is not marked is the same on both.

## Connection

### WebSocket URL

```
Development: ws://localhost:18789/ws/metrics
Production: wss://your-domain.com/ws/metrics
```

| Path | What it is for |
|------|----------------|
| `/ws/metrics` | Channels to subscribe to; the rest of this page describes it |
| `/ws/collab/{docId}` | Editing a personality or a skill together (see [Collaborative Editing](#collaborative-editing)) |
| `/ws/video/{sessionId}` | Frames of a video stream (see [Video Streams](#video-streams)) |

### Authentication

The client offers its access token as the WebSocket subprotocol `token.<jwt-token>`. A token in the query string and API keys are not accepted.

```javascript
const ws = new WebSocket('ws://localhost:18789/ws/metrics', [`token.${token}`]);
```

The server closes the connection straight after it opened if it refuses it:

| Close code | Meaning |
|------------|---------|
| `4401` | The token is missing, invalid or revoked |
| `4403` | The user may not open this path. On the gateway also: video streaming is switched off |
| `4400` | The `docId` in the path is not valid |
| `4404` | There is no such document (sy-core) or video session (gateway) |
| `1013` | sy-core: too many connections, or the database is not available; try again later |

---

## Message Protocol

Messages are JSON text. `timestamp` is in milliseconds since 1970.

### Client → Server

#### Subscribe to Channels

```json
{
  "type": "subscribe",
  "payload": {
    "channels": ["metrics", "notifications"]
  }
}
```

#### Unsubscribe from Channels

```json
{
  "type": "unsubscribe",
  "payload": {
    "channels": ["notifications"]
  }
}
```

Other messages are ignored. There is no message that runs a command; use the [REST API](rest-api.md) for that.

### Server → Client

#### Acknowledgment

The answer to `subscribe` names the channels that were subscribed to. Channels the user may not read are left out.

```json
{
  "type": "ack",
  "channel": "system",
  "payload": {
    "subscribed": ["metrics", "notifications"]
  },
  "timestamp": 1700000000000,
  "sequence": 0
}
```

The answer to `unsubscribe` has `unsubscribed` instead.

#### Update Message

```json
{
  "type": "update",
  "channel": "notifications",
  "payload": { "...": "..." },
  "timestamp": 1700000000000,
  "sequence": 1700000000000
}
```

There are no error messages: a message that cannot be read is ignored.

---

## Channels

### Channel Authorization

When a client sends a `subscribe` message, each requested channel is checked against the permissions of the user.

| Channel | Required Permission | Built-in roles that have it |
|---------|-------------------|--------------|
| `metrics` | `metrics:read` | `viewer`, `operator`, `auditor`, `admin` |
| `tasks` | `tasks:read` | `viewer`, `operator`, `auditor`, `admin` |
| `soul` | `soul:read` | `viewer`, `operator`, `service`, `admin` |
| `group_chat` | `integrations:read` | `viewer`, `operator`, `service`, `admin` |
| `proactive` | `proactive:read` | `operator`, `auditor`, `admin` |
| `workflows` | `workflows:read` | `admin`; on sy-core also `operator` |
| `audit` | `audit:read` | `auditor`, `admin` |
| `security` | `security_events:read` | `auditor`, `admin` |
| `notifications` | `notifications:read` | `admin` |
| `video_stream` | `capture.screen:capture` | `admin`; on the gateway also `operator` |
| `gpu` (gateway) | `ai:read` | `admin` |
| `excalidraw` (gateway) | `brain:read` | `viewer`, `operator`, `service`, `admin` |

Other channel names cannot be subscribed to on the gateway. On sy-core every user who is signed in can, except for the channels `video:<sessionId>`, which need `capture.screen:capture`.

### What the gateway sends

These are the only channels on which the gateway sends something:

| Channel | When | Payload |
|---------|------|---------|
| `metrics` | Every 5 seconds, if a value has changed | The answer of [`GET /api/v1/metrics`](rest-api.md#metrics) |
| `gpu` | Every 30 seconds | `gpu`: the graphics cards found; `localModels`: `count`, `ollamaAvailable`, `lmstudioAvailable`, `localaiAvailable`, `lastRefreshed` |
| `soul` | A personality or a skill was changed | `{ "event": "updated", "type": "personality", "id": "..." }`; `type` is `personality` or `skill` |
| `notifications` | A notification was created | `{ "notification": { "id", "type", "title", "body", "level", "source", "metadata", "readAt", "createdAt" } }` |
| `excalidraw` | A drawing was stored over the REST API | `{ "documentId": "...", "scene": { ... }, "source": "api" }` |
| `tasks` | A task has started or ended | `tasks`: the running tasks; `total`; and when one has ended its `id`, `name` and `status`, except for answered questions |
| `workflows` | A workflow run has started or ended | `runId`, `workflowId`, `workflowName`, `status`, `error`, `startedAt`, `completedAt` |
| `audit` | Something was written to the audit log | `entry`: `id`, `event`, `level`, `message`, `userId`, `timestamp`; `count`: how many entries came since the last message |
| `security` | A failed sign-in, a rate limit, a refused permission, an injection attempt, an anomaly, a sandbox violation or an emergency access was logged | `id`, `type`, `level`, `message`, `userId`, `timestamp`, `count` |
| `group_chat` | A message came in, went out, or waits as a draft | `{ "type": "channel_updated", "integrationId": "...", "chatId": "..." }`, without the text |
| `proactive` | The assistant has a new suggestion | `{ "type": "new_suggestion", "suggestion": { ... } }` |
| `video_stream` | A video session has started or ended | `{ "type": "session_started", "session": { ... } }` or `session_stopped`; the frames come over [`/ws/video/{sessionId}`](#video-streams) |

Changes in quick succession arrive as one message: `tasks` at most 4 times a second, `audit`, and `group_chat` for each chat, once a second, `security` once in 10 seconds for each `type`. If several gateways share one database, a client gets what happens on the gateway it is connected to.

### What sy-core sends

sy-core sends nothing of its own on these channels. For values such as the metrics, ask the REST API. A channel carries the events that something publishes under its name:

```bash
curl -X POST http://localhost:18789/api/v1/events/bridge/publish \
  -H "Authorization: Bearer <jwt-token>" \
  -H "Content-Type: application/json" \
  -d '{"event": "deployment", "data": {"state": "done"}}'
```

This needs the permission `events:write`. Everyone who subscribed to the channel `deployment` gets `data` as the `payload` of an update message. `event` has 1 to 128 characters: letters, digits, `.`, `_`, `:` and `-`.

---

## Collaborative Editing

`/ws/collab/{docId}` lets several people edit one text. `docId` is `personality:<uuid>` for the system prompt of a personality or `skill:<uuid>` for the instructions of a skill. Messages are binary [Yjs](https://yjs.dev) updates, at most 1 MB each. Joining needs `soul:write`.

The server holds the document. The first client to open it gets one that is made from the saved text; every further client gets its current state first. Changes go to the others and are stored in the database, on sy-core within 2 seconds. The saved prompt or instructions change only when somebody saves in the editor.

sy-core has these limits: 768 KiB per document, 32 clients per document and 256 open documents per server. It closes the connection with `1009` when a change would make the document too large, and with `1011` when the stored document is damaged. A document with a long history starts over from its current text the next time it is opened. Clients on different sy-core servers with one database see each other's changes only when their own server saves the next one.

---

## Video Streams

`/ws/video/{sessionId}` sends the frames of a video stream session. It needs `capture.screen:capture`.

- On the gateway the security policies `allowVideoStreaming` and `allowDesktopControl` must be on. The session is started with `POST /api/v1/video/stream/start`. The server sends `{ "type": "session_started", "session": { ... } }`, then `{ "type": "frame", "frame": { ... } }` for each frame, and `session_stopped` or `session_error` at the end. It closes with code `4404` if there is no such session.
- sy-core cannot capture video: `POST /api/v1/video/stream/start` answers `501`. The path passes on events that are published under the name `video:<sessionId>`.

---

## Client Implementation Examples

### JavaScript/TypeScript

```typescript
class SecureYeomanWebSocket {
  private ws!: WebSocket;
  private subscriptions: Set<string> = new Set();
  private messageHandlers: Map<string, (payload: any) => void> = new Map();

  constructor(
    private url: string,
    private getToken: () => string
  ) {
    this.connect();
  }

  private connect() {
    this.ws = new WebSocket(this.url, [`token.${this.getToken()}`]);

    this.ws.onopen = () => {
      if (this.subscriptions.size > 0) {
        this.send('subscribe', [...this.subscriptions]);
      }
    };

    this.ws.onmessage = (event) => {
      const { type, channel, payload } = JSON.parse(event.data);
      if (type === 'update') {
        this.messageHandlers.get(channel)?.(payload);
      }
    };

    this.ws.onclose = () => {
      // See "Reconnection Strategy" for a better delay
      setTimeout(() => this.connect(), 5000);
    };
  }

  private send(type: string, channels: string[]) {
    if (this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type, payload: { channels } }));
    }
  }

  subscribe(channels: string[]) {
    channels.forEach((ch) => this.subscriptions.add(ch));
    this.send('subscribe', channels);
  }

  unsubscribe(channels: string[]) {
    channels.forEach((ch) => this.subscriptions.delete(ch));
    this.send('unsubscribe', channels);
  }

  on(channel: string, handler: (payload: any) => void) {
    this.messageHandlers.set(channel, handler);
  }
}

// Usage
const client = new SecureYeomanWebSocket('ws://localhost:18789/ws/metrics', () => token);

client.on('metrics', (metrics) => {
  console.log('Metrics update:', metrics);
});

client.on('notifications', ({ notification }) => {
  console.log('Notification:', notification.title);
});

client.subscribe(['metrics', 'notifications']);
```

### Python

```python
import asyncio
import json

import websockets


async def main(token: str):
    url = "ws://localhost:18789/ws/metrics"
    async with websockets.connect(url, subprotocols=[f"token.{token}"]) as ws:
        await ws.send(json.dumps({
            "type": "subscribe",
            "payload": {"channels": ["metrics", "notifications"]},
        }))
        async for text in ws:
            message = json.loads(text)
            if message["type"] == "update":
                print(message["channel"], message["payload"])


asyncio.run(main("<jwt-token>"))
```

---

## Reconnection Strategy

### Recommended Reconnection Logic

1. **Immediate Reconnection**: Try to reconnect immediately after disconnection
2. **Exponential Backoff**: Increase delay between attempts (1s, 2s, 4s, 8s, max 30s)
3. **Jitter**: Add random variation to prevent thundering herd
4. **Max Attempts**: Limit reconnection attempts or implement manual refresh

After close code `4401`, get a new token first. Subscriptions belong to a connection: send them again after reconnecting.

### Connection Health Monitoring

The server sends WebSocket-level `ping` frames every 30 seconds. A client that has not answered for 60 seconds is disconnected. The gateway does this on `/ws/metrics` only. Most WebSocket libraries answer pings automatically — no application-level code is needed.

If you want to detect connection health from the client side, you can listen for the `ping` event (Node.js) or rely on the browser's built-in pong handling:

```typescript
// Node.js: ws library handles pong automatically, but you can listen:
ws.on('ping', () => {
  // Server is alive — pong is sent automatically by the ws library
});

// Browser: WebSocket API handles ping/pong transparently at the protocol level.
// No application code needed. If the connection drops, the 'close' event fires.
```

---

## Limits

| Limit | sy-core | Gateway |
|-------|---------|---------|
| Connections | 512 in all, 128 per user, on all three paths together; more are closed with code `1013` | `/ws/metrics`: 100 in all (`gateway.maxWsClients` in the configuration); the one that has been silent longest is closed with code `1008` |
| Size of a message from the client | 64 KB on `/ws/metrics` and `/ws/video`, 1 MB on `/ws/collab` | 1 MB |
| Channels in one `subscribe` message | 50 | 50 |
| Channels per connection | 64 | no limit |
| Time to take a message | 10 seconds, then the connection is closed | no limit |

There is no limit on the number of messages.

---

## Security Considerations

- **Authentication Required**: Every connection needs a valid access token
- **Channel Authorization**: Subscriptions are checked against RBAC permissions (see [Channel Authorization](#channel-authorization))
- **Heartbeat**: Server pings every 30 seconds; unresponsive connections are terminated after 60 seconds
- **Loss of access**: sy-core checks every 30 seconds whether the token was revoked, or the user was deactivated or got other rights, and closes the connection then. The gateway checks this only when the connection opens
- **Expired tokens**: A connection stays open when its token expires; the next one needs a new token

---

## Related Documentation

- [REST API](rest-api.md)
- [Security Model](../guides/security/security-model.md)
- [Configuration Reference](../configuration.md)
