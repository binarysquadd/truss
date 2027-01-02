---
title: Realtime
description: "Listen for Postgres inserts, updates and deletes over a WebSocket in Truss: turn on a table, connect, and handle the events."
---

!!! note "Signing in to `/api`"

    Samples that call `/api` leave out the session cookie and the `X-CSRF-Token` header that writes need.
    See [Call the dashboard API from a script](../api-reference/rest-api.md#call-the-dashboard-api-from-a-script).

Truss provides realtime subscriptions using PostgreSQL's LISTEN/NOTIFY mechanism and WebSocket connections. Subscribe to table changes and receive events instantly.

## How it works

1. You create a subscription for a table (e.g., `public.messages`)
2. Truss creates a PostgreSQL trigger on that table
3. On INSERT, UPDATE, or DELETE, the trigger sends a NOTIFY to a channel
4. Truss's dedicated LISTEN connection picks up the notification
5. The event goes to the console, and to the clients of your organization that subscribed to that table

## Setup

No additional services required: realtime works with just PostgreSQL. The WebSocket server is built into the Truss API.

## Subscribing via dashboard

Navigate to **Realtime** in the sidebar. You'll see:

- Active subscriptions and their status
- A live event log (last 200 events)
- Controls to subscribe/unsubscribe from tables

## Subscribing via API

### Create a subscription

```bash
curl -X POST http://localhost:3000/api/realtime/subscribe \
  -H "Content-Type: application/json" \
  -d '{
    "schema": "public",
    "table": "messages"
  }'
```

This creates a trigger on `public.messages` that fires on INSERT, UPDATE, and DELETE.

### Remove a subscription

```bash
curl -X DELETE http://localhost:3000/api/realtime/subscribe \
  -H "Content-Type: application/json" \
  -d '{
    "schema": "public",
    "table": "messages"
  }'
```

### List subscriptions

```bash
curl http://localhost:3000/api/realtime/subscriptions
```

### Check status

```bash
curl http://localhost:3000/api/realtime/status
```

Returns the listener connection status, active channels, connected WebSocket clients, and event log size.

## Connecting via WebSocket

Connect to `/realtime` with a `service_role` API key, then say which tables you want. Do this on your
server:

```javascript
import WebSocket from 'ws';

const ws = new WebSocket(`ws://localhost:3000/realtime?apikey=${process.env.TRUSS_SERVICE_KEY}`);

ws.on('open', () => {
  ws.send(JSON.stringify({ type: 'subscribe', schema: 'public', table: 'messages' }));
});

ws.on('message', (raw) => {
  const event = JSON.parse(raw);
  // {"type":"subscribed","schema":"public","table":"messages","channel":"truss_rt_...","events":["INSERT","UPDATE","DELETE"]}
  // {"type":"INSERT","schema":"public","table":"messages","new":{"id":1,"text":"Hello"},"ts":"2025-01-15T10:00:00Z"}
  if (event.type === 'error') console.error(event.error);
});
```

| Message | Fields |
|---------|--------|
| `subscribe` | `table`, and optionally `schema` (default `public`) and `events`, for example `["INSERT"]` |
| `unsubscribe` | `table`, and optionally `schema` |
| `unsubscribe_all` | None |

The key can also go in an `apikey` header, which keeps it out of the logs of proxies in between.

Realtime must be on for the table first, see above. A connection is closed within 30 seconds after its
key is revoked.

### Which keys receive changes

| Connection | Table changes | Presence |
|------------|---------------|----------|
| Console (signed in) | All tables of your organization that have realtime on | Yes |
| `service_role` key | Tables it subscribed to, in the key's database | Channels it joined |
| `anon` key | Refused with `SERVICE_ROLE_REQUIRED` | Channels it joined |

Row-level security is not applied to events, so an `anon` key could otherwise read rows that your
policies hide. To update a browser, receive events on your server and pass on what each user may see,
or send a signal and let the browser read the rows again through `/v1/db`, where policies apply.

### Event format

Each event contains:

- `schema`: the table's schema (usually `public`)
- `table`: the table name
- `type`: `INSERT`, `UPDATE`, or `DELETE`
- `new`: the row after the change (not on `DELETE`)
- `old`: the row before the change (on `UPDATE` and `DELETE`)
- `ts`: when the change happened

Postgres limits an event to 8 KB. When a row is larger, the event has no `new` or `old`. It has
`too_large: true` and `key`, the primary key (`null` if the table has none), so you can fetch the
row yourself. Webhooks do the same.

## Event log

Truss keeps the last 200 events in memory. Fetch them via:

```bash
curl http://localhost:3000/api/realtime/events
```

Clear the log:

```bash
curl -X POST http://localhost:3000/api/realtime/clear-log
```

## Available tables

List tables eligible for realtime subscriptions:

```bash
curl http://localhost:3000/api/realtime/tables
```

## How LISTEN/NOTIFY triggers work

Under the hood, Truss creates a PostgreSQL trigger function for each subscription. Here is what happens step by step:

1. **Trigger creation**: when you subscribe to `public.messages`, Truss adds a trigger to the table. It fires `AFTER INSERT OR UPDATE OR DELETE`. Its name is `truss_rt_` followed by a hash of the organization, schema and table.
2. **NOTIFY payload**: the trigger function builds the JSON event and calls `pg_notify` on a channel with that name. If this fails, Postgres logs a warning and your write still succeeds.
3. **LISTEN connection**: a dedicated `pg.Client` (separate from the connection pool) runs `LISTEN` on that channel. This connection is long-lived and auto-reconnects on failure.
4. **Broadcast**: when a notification arrives, Truss deserializes the JSON and sends it to the console and to the clients of that organization that subscribed to the table.

## Choosing events { #subscription-filters }

Name the events you want when you subscribe:

```javascript
ws.send(JSON.stringify({ type: 'subscribe', table: 'messages', events: ['INSERT'] }));
```

Conditions on columns are not supported. Filter the events in your code.

## Event Log Browsing

Truss keeps the last 200 events in an in-memory ring buffer. This is useful for debugging and monitoring without needing a separate logging service.

### Fetch events

```bash
curl http://localhost:3000/api/realtime/events
```

Returns an array of recent events, newest first. Each entry matches the standard event format shown above.

### Clear the log

```bash
curl -X POST http://localhost:3000/api/realtime/clear-log
```

The event log is in-memory only and resets when the API server restarts.

Changes made while the API or its database connection is restarting are not sent afterwards. After a reconnect, read the table again to catch up.

### Dashboard

The **Realtime** panel in the dashboard shows a live-updating event log. Events appear in real time as they occur, with color-coded operation badges (green for INSERT, yellow for UPDATE, red for DELETE).

## Connecting from Client Applications

### Passing changes on to browsers

This server holds the key and sends each browser only a signal. The browser then reads the rows through
`/v1/db`, where row-level security applies.

```javascript
import WebSocket, { WebSocketServer } from 'ws';

const browsers = new WebSocketServer({ port: 4000 });

function connect() {
  const truss = new WebSocket(`ws://localhost:3000/realtime?apikey=${process.env.TRUSS_SERVICE_KEY}`);
  truss.on('open', () => truss.send(JSON.stringify({ type: 'subscribe', table: 'messages' })));
  truss.on('message', (raw) => {
    const { type, table } = JSON.parse(raw);
    if (!['INSERT', 'UPDATE', 'DELETE'].includes(type)) return;
    for (const browser of browsers.clients) browser.send(JSON.stringify({ changed: table }));
  });
  truss.on('error', () => {});
  truss.on('close', () => setTimeout(connect, 2000));
}
connect();
```

### Python

```python
import asyncio
import json
import os
import websockets

async def listen():
    url = f"ws://localhost:3000/realtime?apikey={os.environ['TRUSS_SERVICE_KEY']}"
    async with websockets.connect(url) as ws:
        await ws.send(json.dumps({"type": "subscribe", "table": "messages"}))
        async for message in ws:
            event = json.loads(message)
            print(event["type"], event.get("table"), event.get("new"))

asyncio.run(listen())
```

## Architecture notes

- The LISTEN connection is a dedicated `pg.Client` (separate from the connection pool)
- It auto-reconnects on errors
- A write never fails because of realtime: rows too large for one event arrive with `too_large: true`
- Subscriptions are persisted in the database
- Webhook triggers can also fire on realtime events (see [Webhooks](webhooks.md))
