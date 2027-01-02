---
title: Queues
description: "Run background jobs with Truss Queues: send messages over HTTP or in the same SQL transaction as your data, with workers, retries, ordering and delivery to a URL."
---

A queue holds work until something does it: emails to send, files to process, calls to another service. Your
app sends a message and carries on. A worker takes the message, or Truss sends it to a URL of yours.

Queues run on your Postgres, so there is no extra server, and they are in your backups. They are included in every install.

## What you get

- **A message is stored before you get an answer.** It stays until a worker finishes it, every attempt fails, or its time limit ends.
- **Retries with growing pauses**, and a list of dead messages that you can look at and send again.
- **Ordered queues**, which keep the order for each customer, order or file.
- **Sending from SQL**, so a row and its message are saved together or not at all.
- **Delivery to a URL**, signed, for apps without a worker.

!!! warning "A message can arrive twice"

    When a worker does the work and then loses its connection, Truss cannot know that the work was done, so it
    hands the message out again. Every queue with retries does this. Make your code safe to run twice,
    for example by saving the message `id` with the result.

## Create a queue

In the console, open **Queues** and select **New queue**. Or use the API with a `service_role` key:

```bash
curl -X POST http://localhost:3000/v1/queues \
  -H "apikey: truss_sk_your_key" -H "Content-Type: application/json" \
  -d '{"name": "emails"}'
```

Then create a **queue key** under **Settings > API Keys**. It starts with `truss_qk_`, works only with queues, and can
be limited to sending, to receiving, and to the queues you choose. Give the sender and the worker a key each.

## Send messages

=== "JavaScript"

    ```javascript
    const resp = await fetch("http://localhost:3000/v1/queues/emails/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: process.env.TRUSS_QUEUE_KEY },
      body: JSON.stringify({
        messages: [
          // The same idempotency_key is stored once, so a retry is safe
          { body: { to: "ada@example.com", template: "welcome" }, idempotency_key: "welcome-42" },
          { body: { to: "ada@example.com", template: "tips" }, delay_seconds: 86400 },
        ],
      }),
    });
    if (!resp.ok) throw new Error((await resp.json()).error);
    ```

=== "Python"

    ```python
    import os, requests

    resp = requests.post("http://localhost:3000/v1/queues/emails/messages",
        headers={"apikey": os.environ["TRUSS_QUEUE_KEY"]},
        json={"messages": [
            # The same idempotency_key is stored once, so a retry is safe
            {"body": {"to": "ada@example.com", "template": "welcome"}, "idempotency_key": "welcome-42"},
            {"body": {"to": "ada@example.com", "template": "tips"}, "delay_seconds": 86400},
        ]},
        timeout=10,
    )
    resp.raise_for_status()
    ```

=== "SQL"

    ```sql
    begin;
    insert into orders (id, total) values (42, 99);
    select truss_queue.send('emails', '{"order_id": 42}', '{"idempotency_key": "order-42"}');
    commit;
    ```

| Field | What it does |
|---|---|
| `body` | Any JSON, up to 128 KB. For files, store the file and send its path |
| `idempotency_key` | Sending the same key again returns the first message. It works for as long as Truss keeps that message |
| `delay_seconds` | Wait before the first attempt, up to 14 days. Not for ordered queues |
| `priority` | `-100` to `100`, higher first. Not for ordered queues |
| `ordering_key` | Needed in ordered queues. See [Keep an order](#keep-an-order) |

Look at each entry in the answer: one call can accept some messages and refuse another, for example because its
`idempotency_key` was already used with a different body.

**Use SQL when the message belongs to a row.** If your app saves an order and then calls an API, a crash between the two loses
the message. In one transaction that cannot happen. The function works in the same database as your tables, and the Postgres role
that your server uses can call it. The `anon` and `authenticated` roles cannot.

## Take messages with a worker

A worker asks for messages, does the work, and reports back. While it works, the message is leased to it and nobody else gets it.

=== "JavaScript"

    ```javascript
    const queue = "http://localhost:3000/v1/queues/emails";
    const post = async (path, body) => {
      const resp = await fetch(queue + path, {
        method: "POST",
        headers: { "Content-Type": "application/json", apikey: process.env.TRUSS_QUEUE_KEY },
        body: JSON.stringify(body),
      });
      if (!resp.ok) throw new Error((await resp.json()).error);
      return resp.json();
    };

    while (true) {
      try {
        // Waits up to 20 seconds for a message, so this loop is not busy
        const { messages } = await post("/pull", { max_messages: 1, wait_seconds: 20 });
        for (const { lease_id, body } of messages) {
          // For work that takes longer than the lease
          const alive = setInterval(() => post("/extend", { lease_ids: [lease_id] }).catch(() => {}), 10_000);
          try {
            await handle(body); // your code
            await post("/ack", { acks: [{ lease_id }] });
          } catch (err) {
            await post("/ack", { retries: [{ lease_id, error: String(err) }] });
          } finally {
            clearInterval(alive);
          }
        }
      } catch (err) {
        console.error(err);
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
    ```

=== "Python"

    ```python
    import os, time, requests

    queue = "http://localhost:3000/v1/queues/emails"
    session = requests.Session()
    session.headers["apikey"] = os.environ["TRUSS_QUEUE_KEY"]

    def post(path, body):
        resp = session.post(queue + path, json=body, timeout=30)
        resp.raise_for_status()
        return resp.json()

    while True:
        try:
            # Waits up to 20 seconds for a message, so this loop is not busy
            for message in post("/pull", {"max_messages": 1, "wait_seconds": 20})["messages"]:
                try:
                    handle(message["body"])  # your code
                except Exception as err:
                    post("/ack", {"retries": [{"lease_id": message["lease_id"], "error": str(err)}]})
                else:
                    post("/ack", {"acks": [{"lease_id": message["lease_id"]}]})
        except requests.RequestException as err:
            print(err)
            time.sleep(2)
    ```

`POST /ack` takes three lists, in one call of up to 100 messages:

| List | Meaning |
|---|---|
| `acks` | Done |
| `retries` | Try again later. Add `delay_seconds` to choose when |
| `rejects` | Do not try again. The message becomes dead at once |

A lease lasts 30 seconds unless you change it. If a worker crashes, the lease ends and another worker gets the message. If a worker
reports back too late, the answer says `lease_lost` for that message: somebody else may already have it. One attempt can last 15
minutes in total, however often the lease is extended.

**Take many messages in each call when they are small.** A key may make 3,000 requests a minute from one address by default, and a
call can take and finish up to 100 messages. See [Request limits](../getting-started/configuration.md#request-limits).

## Have Truss call a URL

For apps without a worker, such as serverless functions. Truss sends each message as a `POST` request with the body
as it is. Any `2xx` answer means done.

Set the URL in the queue's **Delivery** tab, or:

```bash
curl -X PUT http://localhost:3000/v1/queues/emails/push \
  -H "apikey: truss_sk_your_key" -H "Content-Type: application/json" \
  -d '{"url": "https://example.com/jobs"}'
```

The answer has a signing secret, shown once. Check the signature before you trust a request. It follows
[Standard Webhooks](https://www.standardwebhooks.com/), so you can use one of its libraries:

```javascript
import { Webhook } from "standardwebhooks";
import express from "express";

const webhook = new Webhook(process.env.QUEUE_SIGNING_SECRET);
const app = express();
app.post("/jobs", express.raw({ type: "*/*" }), async (req, res) => {
  let body;
  try { body = webhook.verify(req.body, req.headers); } catch { return res.sendStatus(401); }
  await handle(body, req.get("webhook-id")); // your code. The id stays the same when a message is tried again
  res.sendStatus(204);
});
app.listen(4000);
```

| Your answer | What Truss does |
|---|---|
| `2xx` | Marks the message as done |
| `429`, `503` or no connection | Slows down for the whole queue, and follows `Retry-After` up to one day |
| `410` | Turns the URL off. Messages wait until you set it again |
| Header `Truss-No-Retry: true` | Makes the message dead at once |
| Anything else, a redirect, or no answer in 15 seconds | Tries again with a growing pause |

- Five requests are open at a time for each queue. Change it with `max_in_flight`, and the time limit with `timeout_seconds` (up to 30).
- With the default five attempts, retries end within minutes. To get through a long outage, use `max_attempts` 15, `retry_delay_seconds` 10 and
    `retry_delay_max_seconds` 14400. That is about 17 hours.
- After five days of nothing but failures, the URL is turned off and its messages wait.
- After you rotate the secret, requests are signed with both secrets for 24 hours.
- Private addresses are refused. To allow one, set [`DELIVERY_ALLOWED_HOSTS`](../getting-started/configuration.md#queues-and-webhooks).

## Keep an order

Create the queue with `"type": "ordered"`, and give each message an `ordering_key`, such as a customer number. Messages
with the same key are handled one after the other. Different keys run side by side.

If a message becomes dead, the later ones with its key wait, because skipping one would break the order. Fix the cause and retry it, or
delete it to skip it. Dead messages of an ordered queue are never removed on their own.

## When something fails

After the last attempt, a message is **dead**. Open the queue in the console and filter by **Dead** to see every attempt with its
error. Fix the cause, then send them again there, or:

```bash
# Counts them first. Use false to send them again
curl -X POST http://localhost:3000/v1/queues/emails/redrive \
  -H "apikey: truss_sk_your_key" -H "Content-Type: application/json" \
  -d '{"dry_run": true}'
```

You can also pause a queue: **pause delivery** keeps accepting messages and hands out none, and **pause sending** refuses new ones.

**After you restore a backup, queues and webhooks are on hold.** The copy contains messages that the original may already have handled, such as emails that
were sent. The Queues and Webhooks screens ask whether to run the waiting messages or remove them. Until then your app can send, but nothing is handed out. Each account with its own database decides for its own queues.

## Settings

Changes apply to messages sent afterwards.

| Setting | Default | Meaning |
|---|---|---|
| `lease_seconds` | 30 | How long a worker has a message before it must finish or extend (10 to 3600) |
| `attempt_limit_seconds` | 900 | Longest time for one attempt |
| `max_attempts` | 5 | Attempts before a message is dead |
| `retry_delay_seconds` | 5 | Pause before the second attempt. It doubles each time |
| `retry_delay_max_seconds` | 3600 | Longest pause |
| `message_ttl_seconds` | 14 days | A message nobody takes in this time becomes dead |
| `done_retention_seconds` | 3 days | How long finished messages are kept |
| `dead_retention_seconds` | 30 days | How long dead messages are kept |
| `max_waiting` | 1,000,000 | The queue refuses new messages above about this number |

## API

Every route also exists under `/api/queues` for the console. Errors have a `code` you can check, such as `queue_full`.

| Method | Path | Key permission |
|---|---|---|
| `GET` `POST` | `/v1/queues` | any, `manage` |
| `GET` `PATCH` `DELETE` | `/v1/queues/:queue` | any, `manage`, `manage` |
| `POST` | `/v1/queues/:queue/messages` | `send` |
| `GET` | `/v1/queues/:queue/messages`, `/messages/:id` | `manage` |
| `DELETE` | `/v1/queues/:queue/messages/:id` | `manage` |
| `POST` | `/v1/queues/:queue/pull`, `/ack`, `/extend` | `consume` |
| `POST` | `/v1/queues/:queue/redrive`, `/purge` | `manage` |
| `PUT` `DELETE` | `/v1/queues/:queue/push` | `manage` |
| `POST` | `/v1/queues/:queue/push/rotate-secret` | `manage` |
| `POST` | `/v1/queues/resume` | `manage` |

The details are in the OpenAPI file at `/v1/openapi.json` of your install.

## Watch your queues

The console shows how many messages wait, run and failed. `/metrics` has the same numbers, and the included
[alerts](observability.md) tell you when a queue falls behind, has new dead messages, or stopped sending to its URL.

AI agents can look at queues, and retry dead messages if you allow it. See [MCP Server](mcp.md).

## How fast it is

Measured on a GitHub test server with 4 CPUs that ran everything: Postgres, two API servers and eight clients, with messages of about 200 bytes.

| Messages in each call | Sent per second | Taken and finished per second |
|---|---|---|
| 1 | 580 | 330 |
| 100 | 10,400 | 6,100 |

Your numbers depend on your disk and on what else Postgres does. The same test also kills the API servers and Postgres while messages move, and
checks that every stored message is handled. It is in the repository as `hack/e2e/queue-crash.mjs`, and runs on every change.

## Limits

- 128 KB for a message, 256 KB and 100 messages for a call, 500 queues for a database.
- A message goes to one worker. To tell several parts of your app, send it to several queues.
- There is no replay of finished messages and no stream that many readers follow. If you need that, or much more speed than in the table above, use Kafka or NATS.
- No schedules (cron). Use [`pg_cron`](extensions.md) if your Postgres has it, and send from SQL.
- Queues share your database. A large burst of messages uses the same CPU and disk as your queries.
