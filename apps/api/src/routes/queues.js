// Queues over HTTP: /v1/queues for apps and agents, /api/queues for the console. Both run the same code.
import express from "express";
import { queueKeyAuth } from "../lib/api-keys.js";
import { writeAuditLog } from "../lib/internal.js";
import { trackFeature } from "../lib/observability.js";
import { resumeEngine } from "../lib/queue-engine.js";
import * as q from "../lib/queues.js";
import logger from "../lib/logger.js";

const log = logger.child({ module: "queues" });
export const router = express.Router();

const dbOf = (req) => req.tenantDbName || null;
const refuse = (status, code, message) => { throw new q.QueueError(status, code, message); };

// ─── Who may do what ───

/** need: read, send, consume or manage. A queue key has some of these, for some queues. */
function checkAccess(req, need) {
  const { apiKey, org, tenant } = req;
  if (!apiKey) {
    if (!tenant) refuse(401, "unauthorized", "Authentication required.");
    if (need !== "read" && org?.role === "viewer") refuse(403, "forbidden", "Viewers can look at queues, but not change them.");
    return;
  }
  if (apiKey.keyType === "service_role") return;
  if (apiKey.keyType !== "queue") refuse(403, "forbidden", "Queues need a service_role key or a queue key.");
  const { queues, permissions = [] } = apiKey.queueAccess ?? {};
  if (need !== "read" && !permissions.includes(need)) refuse(403, "forbidden", `This key was not given "${need}".`);
  const name = req.params.queue ?? req.body?.name;
  if (queues && name !== undefined && !queues.includes(name)) refuse(403, "forbidden", "This key does not cover this queue.");
}

const actor = (req) => req.apiKey?.id ?? "dashboard";
const audit = (req, action, id, payload = {}) => writeAuditLog(actor(req), `queue.${action}`, "queue", id, payload, req.tenant?.id || null).catch(() => {});

function route(method, path, need, handler) {
  const run = async (req, res) => {
    try {
      checkAccess(req, need);
      const { status = 200, ...body } = await handler(req, res);
      if (!res.writableEnded && !res.destroyed) res.status(status).json(body);
    } catch (err) {
      if (err instanceof q.QueueError) return res.status(err.status).json({ error: err.message, code: err.code });
      log.error({ err: err.message, path }, "queue request failed");
      return res.status(500).json({ error: "The queue could not answer. Please try again.", code: "internal_error" });
    }
  };
  router[method](`/v1/queues${path}`, queueKeyAuth, run);
  router[method](`/api/queues${path}`, run);
}

// ─── Queues ───

route("get", "", "read", async (req) => {
  const result = await q.listQueues(dbOf(req));
  const only = req.apiKey?.queueAccess?.queues;
  return only ? { ...result, queues: result.queues.filter((x) => only.includes(x.name)) } : result;
});

route("post", "", "manage", async (req) => {
  const queue = await q.createQueue(dbOf(req), req.body);
  audit(req, "create", queue.name, { type: queue.type });
  trackFeature(req.tenant?.id || null, "queues", "create");
  return { status: 201, queue };
});

// After a restore: deliver what was waiting, or remove it first.
route("post", "/resume", "manage", async (req) => {
  if (req.apiKey?.queueAccess?.queues) refuse(403, "forbidden", "This key does not cover every queue.");
  if (req.agent) refuse(403, "forbidden", "Agents cannot decide this.");
  const clear = req.body?.clear === true;
  const resumed = await resumeEngine(dbOf(req), { clear });
  if (resumed) audit(req, "resume", null, { clear });
  return { resumed };
});

route("get", "/:queue", "read", async (req) => ({ queue: await q.getQueue(dbOf(req), req.params.queue) }));

route("patch", "/:queue", "manage", async (req) => {
  const queue = await q.updateQueue(dbOf(req), req.params.queue, req.body);
  audit(req, "update", queue.name, { changed: Object.keys(req.body ?? {}) });
  return { queue };
});

route("delete", "/:queue", "manage", async (req) => {
  await q.deleteQueue(dbOf(req), req.params.queue);
  audit(req, "delete", req.params.queue);
  return { ok: true };
});

route("post", "/:queue/purge", "manage", async (req) => {
  const result = await q.purgeQueue(dbOf(req), req.params.queue);
  audit(req, "purge", req.params.queue, result);
  return result;
});

// ─── Messages ───

route("post", "/:queue/messages", "send", async (req) => ({ status: 202, ...(await q.sendMessages(dbOf(req), req.params.queue, req.body)) }));
route("get", "/:queue/messages", "manage", (req) => q.listMessages(dbOf(req), req.params.queue, req.query));
route("get", "/:queue/messages/:id", "manage", async (req) => ({ message: await q.getMessage(dbOf(req), req.params.queue, req.params.id) }));

route("delete", "/:queue/messages/:id", "manage", async (req) => {
  await q.deleteMessage(dbOf(req), req.params.queue, req.params.id);
  audit(req, "message.delete", req.params.queue, { message_id: req.params.id });
  return { ok: true };
});

route("post", "/:queue/pull", "consume", async (req, res) => {
  const gone = new AbortController();
  res.on("close", () => gone.abort());
  res.set("Cache-Control", "no-store");
  const { messages } = await q.pullMessages(dbOf(req), req.params.queue, req.body, gone.signal);
  if (gone.signal.aborted && messages.length) await q.giveBack(dbOf(req), req.params.queue, messages);
  return { messages };
});

route("post", "/:queue/ack", "consume", (req) => q.settleMessages(dbOf(req), req.params.queue, req.body));
route("post", "/:queue/extend", "consume", (req) => q.extendLeases(dbOf(req), req.params.queue, req.body));

route("post", "/:queue/redrive", "manage", async (req) => {
  const result = await q.redrive(dbOf(req), req.params.queue, req.body);
  if (result.resent) audit(req, "redrive", req.params.queue, { resent: result.resent });
  return result;
});

// ─── Delivery to a URL ───

route("put", "/:queue/push", "manage", async (req) => {
  const { signing_secret: secret, ...queue } = await q.setPush(dbOf(req), req.params.queue, req.body);
  audit(req, "push.set", queue.name, { host: new URL(queue.push.url).host });
  return { queue, ...(secret ? { signing_secret: secret } : {}) };
});

route("delete", "/:queue/push", "manage", async (req) => {
  const queue = await q.removePush(dbOf(req), req.params.queue);
  audit(req, "push.remove", queue.name);
  return { queue };
});

route("post", "/:queue/push/rotate-secret", "manage", async (req) => {
  const result = await q.rotatePushSecret(dbOf(req), req.params.queue);
  audit(req, "push.rotate_secret", req.params.queue);
  return result;
});
