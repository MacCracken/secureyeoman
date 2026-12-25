# Notifications Guide

Notifications are messages of the server that the bell in the dashboard shows. The TypeScript
gateway creates them for heartbeat checks, alert rules and failed evaluations.

> **`sy-core` creates no notifications yet.** It has no heartbeat and does not evaluate alert rules.
> It shows, marks and deletes the notifications already in the database, and it stores the channels of
> each user, but sends nothing to them.

---

## Overview

Notifications are stored in the PostgreSQL table `notifications`. The gateway also pushes new ones to
connected dashboards over the WebSocket channel `notifications`. The bell loads the list again every
minute.

---

## Notification Levels

| Level      | Use case                                      |
|------------|-----------------------------------------------|
| `info`     | A heartbeat check that is OK                  |
| `warn`     | A heartbeat check with a warning, a failed evaluation |
| `error`    | A heartbeat check that failed, an alert rule that fired |
| `critical` | Not used by the gateway itself                |

---

## How Heartbeat Alerts Work (TypeScript Gateway)

When a heartbeat check fires a `notify` action, the alert is automatically:

1. **Stored** in the `notifications` table with `source: 'heartbeat'`.
2. **Pushed** over the `notifications` WebSocket channel to all connected dashboards.
3. **Written to the log** as `[HEARTBEAT ALERT]` if the channel is `console`, or **sent** through the integrations of the channel.

Example for the gateway's config file (`secureyeoman.yaml`) that triggers a notification on error. A list of `checks` replaces the default checks:

```yaml
heartbeat:
  enabled: true
  intervalMs: 60000
  checks:
    - name: System Health
      type: system_health
      enabled: true
      actions:
        - condition: on_error
          action: notify
          config:
            channel: console
            messageTemplate: "{{check.name}} failed: {{result.message}}"
```

`channel` is `console`, `email`, `slack`, `telegram` or `discord`. Except for `console`, the message goes
to every entry of `recipients`, through all running integrations of this platform. Without `recipients`,
nothing is sent, but the notification still appears in the app.

To send to Telegram:

```yaml
actions:
  - condition: on_error
    action: notify
    config:
      channel: telegram
      recipients:
        - "-100123456789"
      messageTemplate: "{{check.name}} failed: {{result.message}}"
```

`condition` is `always`, `on_ok`, `on_warning` or `on_error`. With `integrationId` in `config`, the message goes
through this integration only.

---

## Job Completion Notifications (TypeScript Gateway)

Get notified when workflows, distillation jobs, evaluations, or fine-tune jobs complete or fail.

### How It Works

When a job finishes, the gateway checks its result against all enabled alert rules, under metric paths of the form `jobs.<type>.<status>.<field>`. So you configure job notifications the same way as threshold alerts: through [alert rules](../enterprise/observability.md).

### Metric Paths

| Path | Triggered When |
|---|---|
| `jobs.workflow.completed.durationMs` | Workflow succeeds (duration in ms) |
| `jobs.workflow.failed.error` | Workflow fails (value = 1) |
| `jobs.workflow.failed.durationMs` | Workflow fails (duration in ms) |
| `jobs.distillation.completed.samplesGenerated` | Distillation succeeds (sample count) |
| `jobs.distillation.failed.error` | Distillation fails (value = 1) |
| `jobs.evaluation.completed.exactMatch` | Evaluation completes (0.0-1.0) |
| `jobs.evaluation.completed.sampleCount` | Evaluation completes (number of samples) |
| `jobs.finetune.failed.error` | Fine-tune fails (value = 1) |

A finished fine-tune has no metric, so no rule can fire on it.

### Creating Rules

New rules are created through the API. The dashboard lists the rules under **Developers → Alert Rules**, where
you can change, disable and delete them.

```bash
# Alert on any workflow failure
curl -X POST http://localhost:18789/api/v1/alerts/rules \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Workflow failure",
    "metricPath": "jobs.workflow.failed.error",
    "operator": "gt",
    "threshold": 0,
    "cooldownSeconds": 60,
    "enabled": true,
    "channels": [{
      "type": "ntfy",
      "url": "https://ntfy.sh/my-secureyeoman-alerts"
    }]
  }'
```

### Example Rules

| Purpose | Path | Condition |
|---|---|---|
| Workflow takes >5 min | `jobs.workflow.completed.durationMs` | > 300000 |
| Workflow failure | `jobs.workflow.failed.error` | > 0 |
| Distillation failure | `jobs.distillation.failed.error` | > 0 |
| Distillation wrote few samples | `jobs.distillation.completed.samplesGenerated` | < 50 |
| Evaluation low accuracy | `jobs.evaluation.completed.exactMatch` | < 0.5 |
| Fine-tune failure | `jobs.finetune.failed.error` | > 0 |
| High rate-limit hits | `security.rateLimitHitsTotal` | > 100 |

### ntfy Channel

[ntfy](https://ntfy.sh) is a lightweight push notification service. You can use the public instance or self-host.

#### Setup

1. Pick a topic name (e.g., `my-secureyeoman-alerts`)
2. Subscribe on your phone or desktop: `ntfy subscribe my-secureyeoman-alerts`
3. Add an ntfy channel to your alert rule with URL `https://ntfy.sh/my-secureyeoman-alerts`
4. For private topics, put the access token into `routingKey`

#### Channel Configuration

| Field | Description |
|---|---|
| `type` | `ntfy` |
| `url` | Full topic URL, e.g. `https://ntfy.sh/my-topic` or `https://my-ntfy.example.com/alerts` |
| `routingKey` | Optional access token for private topics |

Notifications include the alert title, high priority, and a warning tag. The message contains the rule name, metric value, and threshold.

### Cooldown

Alert rules have a configurable cooldown period (default: 300s). After firing, the rule won't fire again until the cooldown expires. For job failure alerts, consider a shorter cooldown (60s) so you are notified of each failure.

---

## REST API

All endpoints require authentication.

### List notifications

```
GET /api/v1/notifications?unreadOnly=true&limit=20&offset=0
```

Response:
```json
{
  "notifications": [
    {
      "id": "01JXYZ...",
      "type": "heartbeat_alert",
      "title": "System Health",
      "body": "Heartbeat check \"System Health\" returned warning: ...",
      "level": "warn",
      "source": "heartbeat",
      "metadata": { "checkType": "system_health", "status": "warning" },
      "readAt": null,
      "createdAt": 1708876800000
    }
  ],
  "total": 42,
  "unreadCount": 7
}
```

### Get unread count

```
GET /api/v1/notifications/count
```

Returns `{ "unreadCount": 7 }`.

### Mark as read

```
POST /api/v1/notifications/:id/read
```

Returns `{ "ok": true }` on success or `404` if the notification was not found or already read.

### Mark all read

```
POST /api/v1/notifications/read-all
```

Returns `{ "updated": 7 }` with the count of rows updated.

### Delete

```
DELETE /api/v1/notifications/:id
```

Returns `{ "ok": true }` on success.

---

## WebSocket Channel

The TypeScript gateway pushes new notifications over `/ws/metrics`. Subscribe to the `notifications` channel:

```json
{ "type": "subscribe", "payload": { "channels": ["notifications"] } }
```

Messages pushed to the channel have the format:

```json
{
  "type": "update",
  "channel": "notifications",
  "payload": {
    "notification": {
      "id": "01JXYZ...",
      "type": "heartbeat_alert",
      "title": "System Health",
      "body": "Heartbeat check \"System Health\" returned warning: ...",
      "level": "warn",
      "source": "heartbeat",
      "readAt": null,
      "createdAt": 1708876800000
    }
  },
  "timestamp": 1708876800001,
  "sequence": 42
}
```

---

## Dashboard Bell

The notification bell in the header shows the newest 50 notifications. You can mark them as read and
delete them, one by one or all together. The badge shows how many of them are unread.

**Administration → Notifications** has two parts:

- **Notification Preferences** — whether this browser shows notifications, plays a sound, and which kinds
  it shows
- **Notification Channels** — see [Per-User Notification Preferences](#per-user-notification-preferences)

---

## Programmatic Usage

In the code of the TypeScript gateway, inject `NotificationManager` and call `notify()`:

```typescript
await notificationManager.notify({
  type: 'my_alert',
  title: 'Something happened',
  body: 'Details about what happened',
  level: 'warn',
  source: 'my-subsystem',
  metadata: { someKey: 'someValue' },
});
```

This stores the notification, pushes it to connected dashboards and sends it to the channels of the users.

---

## Database Schema

```sql
CREATE TABLE notifications (
  id          TEXT PRIMARY KEY,
  type        TEXT NOT NULL,
  title       TEXT NOT NULL,
  body        TEXT NOT NULL,
  level       TEXT NOT NULL CHECK (level IN ('info', 'warn', 'error', 'critical')),
  source      TEXT,
  metadata    JSONB,
  read_at     BIGINT,
  created_at  BIGINT NOT NULL
);
```

---

## Per-User Notification Preferences

Each user can configure on which external channels they receive notifications, from which severity, and
during which hours not. Both servers store these settings; only the TypeScript gateway sends messages. It
needs a running integration of the platform.

### Dashboard

Navigate to **Administration → Notifications → Notification Channels**. Click **Add** to add a channel.

### API

```
GET    /api/v1/users/me/notification-prefs
POST   /api/v1/users/me/notification-prefs
PUT    /api/v1/users/me/notification-prefs/:id
DELETE /api/v1/users/me/notification-prefs/:id
```

#### Create a Telegram preference

```json
POST /api/v1/users/me/notification-prefs
{
  "channel": "telegram",
  "chatId": "-100123456789",
  "minLevel": "warn",
  "quietHoursStart": 22,
  "quietHoursEnd": 8
}
```

`quietHoursStart` and `quietHoursEnd` are UTC hours (0-23). When `start > end`, the quiet window
wraps overnight (e.g. 22 to 08 means no alerts from 22:00 to 08:00 UTC).

#### Fields

| Field | Type | Description |
|-------|------|-------------|
| `channel` | `slack\|telegram\|discord\|email` | Platform |
| `chatId` | string | Slack or Discord channel ID, Telegram chat ID, or email address |
| `integrationId` | string? | Specific integration to use; null = auto-select first running adapter |
| `enabled` | boolean | Toggle without deletion (default: true) |
| `minLevel` | `info\|warn\|error\|critical` | Minimum severity to send (default: `info`) |
| `quietHoursStart` | 0-23? | UTC hour to start suppressing alerts |
| `quietHoursEnd` | 0-23? | UTC hour to stop suppressing alerts |

---

## Notification Retention

The TypeScript gateway deletes old notifications at its start and every 24 hours. Set the number of days in
its config file:

```yaml
notifications:
  retentionDays: 30   # default; delete notifications older than 30 days
```

`sy-core` keeps notifications until you delete them.

---

## Not Available

- Push notifications to the mobile app
