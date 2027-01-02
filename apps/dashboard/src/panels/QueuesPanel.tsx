// QueuesPanel.tsx: queues and their messages, delivery to a URL, and settings.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowClockwise, ArrowsClockwise, Check, Code, Copy, PaperPlaneTilt, Pause, Play, Plus, Queue as QueueIcon, Trash, Warning } from "@phosphor-icons/react";
import { apiFetch, parseApiResponse, type QueuesView } from "../types";
import { DeveloperSDK } from "./DeveloperSDK";

type State = "waiting" | "scheduled" | "in_progress" | "dead" | "done";
interface Settings {
  lease_seconds: number; attempt_limit_seconds: number; max_attempts: number; retry_delay_seconds: number; retry_delay_max_seconds: number;
  message_ttl_seconds: number; done_retention_seconds: number; dead_retention_seconds: number | null; max_waiting: number;
}
interface Push { url: string; timeout_seconds: number; max_in_flight: number; state: "healthy" | "recovering" | "backing_off" | "disabled"; disabled_reason: string | null; failing_since: string | null; resumes_at: string | null }
interface Queue {
  name: string; type: "standard" | "ordered"; description: string; created_at: string; delivery_paused: boolean; sending_paused: boolean; settings: Settings; push: Push | null;
  counts: { waiting: number; scheduled: number; in_progress: number; dead: number; oldest_waiting_seconds: number; expired_total: number; counted_at: string | null };
}
interface Message {
  id: string; state: State; attempts: number; max_attempts: number; priority: number; ordering_key: string | null; sent_at: string; available_at: string;
  finished_at: string | null; lease_expires_at?: string; reason?: string; error?: string | null; preview?: string; body?: unknown;
  history?: Array<{ attempt: number; outcome: string; error: string | null; status_code: number | null; duration_ms: number | null; created_at: string }>;
}

const REFRESH_MS = 5000;
const STATES: Array<{ id: State; label: string }> = [
  { id: "waiting", label: "Waiting" }, { id: "scheduled", label: "Scheduled" }, { id: "in_progress", label: "In progress" }, { id: "dead", label: "Dead" }, { id: "done", label: "Done" },
];
const REASONS: Record<string, string> = { attempts_exhausted: "Every attempt failed", rejected: "Rejected by the worker", expired: "Not picked up in time", timed_out: "The worker stopped answering" };
const EMPTY: Record<State, string> = {
  waiting: "No messages are waiting.", scheduled: "No messages are scheduled for later.", in_progress: "No worker has a message right now.",
  dead: "No dead messages. A message comes here when all its attempts have failed.", done: "No finished messages are kept right now.",
};

const BUTTON = "truss-btn inline-flex items-center gap-1.5 rounded border px-3 py-1.5 text-xs font-medium disabled:opacity-50";
const PLAIN = `${BUTTON} border-slate-700 text-slate-200 hover:bg-slate-800`;
const MAIN = `${BUTTON} border-accent-600 bg-accent-600/20 text-accent-300 hover:bg-accent-600/30`;
const DANGER = `${BUTTON} border-red-800/50 text-red-300 hover:bg-red-900/30`;
const INPUT = "w-full rounded border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 focus:outline-none focus:ring-1 focus:ring-accent-400";
const CARD = "rounded border border-slate-800 bg-slate-900/40";

async function call<T>(url: string, method = "GET", body?: unknown): Promise<T> {
  const r = await apiFetch(url, { method, ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
  const data = await parseApiResponse(r);
  if (!r.ok) throw new Error(data.error || "The request failed.");
  return data;
}
const messageOf = (e: unknown) => (e instanceof Error ? e.message : "The request failed.");

const UNITS: Array<[number, string]> = [[86_400, "days"], [3600, "hours"], [60, "minutes"], [1, "seconds"]];
const unitOf = (seconds: number) => UNITS.find(([size]) => seconds >= size && seconds % size === 0) ?? UNITS[3];
function duration(seconds: number) {
  const [size, unit] = UNITS.find(([s]) => seconds >= s) ?? UNITS[3];
  const n = Math.floor(seconds / size);
  return `${n} ${n === 1 ? unit.slice(0, -1) : unit}`;
}
const time = (value?: string | null) => (value ? new Date(value).toLocaleString() : "");

function Problem({ text }: { text: string }) {
  return text ? <p role="alert" className="flex items-start gap-2 rounded border border-red-900/50 bg-red-950/20 px-3 py-2 text-sm text-red-300"><Warning size={15} className="mt-0.5 shrink-0" />{text}</p> : null;
}

function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1 block text-xs font-medium text-slate-300">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-xs font-medium text-slate-400">{hint}</span>}
    </label>
  );
}

function DurationField({ label, hint, seconds, onChange }: { label: string; hint?: string; seconds: number; onChange: (seconds: number) => void }) {
  const [unit, setUnit] = useState(() => unitOf(seconds)[0]);
  const [text, setText] = useState(() => String(seconds / unit));
  const change = (value: string, size: number) => { setText(value); setUnit(size); onChange(Math.round(Number(value) * size)); };
  return (
    <div role="group" aria-label={label}>
      <span className="mb-1 block text-xs font-medium text-slate-300">{label}</span>
      <div className="flex gap-2">
        <input type="number" min="0" aria-label={label} value={text} onChange={(e) => change(e.target.value, unit)} className={INPUT} />
        <select aria-label={`${label}: unit`} value={unit} onChange={(e) => change(text, Number(e.target.value))} className={`${INPUT} max-w-32`}>
          {UNITS.map(([size, name]) => <option key={size} value={size}>{name}</option>)}
        </select>
      </div>
      {hint && <span className="mt-1 block text-xs font-medium text-slate-400">{hint}</span>}
    </div>
  );
}

function Secret({ value, until, onDone }: { value: string; until?: string; onDone: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="rounded border border-amber-500/30 bg-amber-500/10 p-3 space-y-2">
      <p className="text-sm font-medium text-amber-300">Copy the signing secret now. It is not shown again.</p>
      <p className="text-sm text-slate-300">Your app uses it to check that a message really comes from this queue.{until && ` The old secret also works until ${time(until)}.`}</p>
      <div className="flex gap-2">
        <code className="min-w-0 flex-1 break-all rounded bg-slate-950 px-3 py-2 text-xs text-slate-100">{value}</code>
        <button onClick={() => navigator.clipboard.writeText(value).then(() => setCopied(true))} className={PLAIN}>{copied ? <Check size={14} /> : <Copy size={14} />}{copied ? "Copied" : "Copy"}</button>
        <button onClick={onDone} className={PLAIN}>Done</button>
      </div>
    </div>
  );
}

function ConfirmName({ name, title, text, action, onConfirm, onCancel }: { name: string; title: string; text: string; action: string; onConfirm: () => void; onCancel: () => void }) {
  const [typed, setTyped] = useState("");
  return (
    <div role="dialog" aria-label={title} className="rounded border border-red-900/50 bg-red-950/20 p-4 space-y-3">
      <p className="text-sm font-medium text-red-300">{title}</p>
      <p className="text-sm text-slate-300">{text}</p>
      <Field label={`Type ${name} to confirm`}><input value={typed} onChange={(e) => setTyped(e.target.value)} className={INPUT} autoFocus /></Field>
      <div className="flex gap-2">
        <button onClick={onConfirm} disabled={typed !== name} className={DANGER}>{action}</button>
        <button onClick={onCancel} className={PLAIN}>Cancel</button>
      </div>
    </div>
  );
}

function Badges({ queue }: { queue: Queue }) {
  const badge = (text: string, look: string) => <span key={text} className={`rounded px-1.5 py-0.5 text-xs font-medium ${look}`}>{text}</span>;
  const amber = "bg-amber-500/10 text-amber-300";
  return (
    <>
      {queue.type === "ordered" && badge("Ordered", "bg-slate-800 text-slate-300")}
      {queue.push && badge("Sends to a URL", "bg-slate-800 text-slate-300")}
      {queue.delivery_paused && badge("Delivery paused", amber)}
      {queue.sending_paused && badge("Sending paused", amber)}
      {queue.push?.state === "disabled" && badge("URL turned off", "bg-red-500/10 text-red-300")}
      {queue.push?.state === "backing_off" && badge("URL not answering", amber)}
      {queue.counts.dead > 0 && badge(`${queue.counts.dead.toLocaleString()} dead`, "bg-red-500/10 text-red-300")}
    </>
  );
}

// ─── List ────────────────────────────────────────────────────────────────────

function OnHold({ base, onDone }: { base: string; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [sure, setSure] = useState(false);
  const [error, setError] = useState("");
  const resume = (clear: boolean) => {
    setBusy(true);
    call(`${base}/resume`, "POST", { clear }).then(onDone).catch((e) => setError(messageOf(e))).finally(() => setBusy(false));
  };
  return (
    <div role="alert" className="rounded border border-amber-500/30 bg-amber-500/10 p-4 space-y-3">
      <p className="text-sm font-medium text-amber-300">This database was restored or copied, so its queues and webhooks are on hold</p>
      <p className="text-sm text-slate-300">Messages in the copy may already have been handled by the original. Nothing is delivered until you choose.</p>
      <Problem text={error} />
      <div className="flex flex-wrap gap-2">
        <button disabled={busy} onClick={() => resume(false)} className={MAIN}>Deliver the waiting messages</button>
        {sure
          ? <button disabled={busy} onClick={() => resume(true)} className={DANGER}>Yes, remove them for good</button>
          : <button disabled={busy} onClick={() => setSure(true)} className={PLAIN}>Remove them and start empty</button>}
      </div>
    </div>
  );
}

/** Webhooks use queues too, so their screen shows the same question after a restore. */
export function RestoredNotice({ apiBaseUrl }: { apiBaseUrl: string }) {
  const base = `${apiBaseUrl}/api/queues`;
  const [held, setHeld] = useState(false);
  const load = useCallback(() => call<{ on_hold: boolean }>(base).then((d) => setHeld(d.on_hold)).catch(() => {}), [base]);
  useEffect(() => { load(); }, [load]);
  return held ? <OnHold base={base} onDone={load} /> : null;
}

function QueueList({ base, open, create }: { base: string; open: (name: string) => void; create: () => void }) {
  const [data, setData] = useState<{ queues: Queue[]; on_hold: boolean } | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(() => call<{ queues: Queue[]; on_hold: boolean }>(base).then((d) => { setData(d); setError(""); }).catch((e) => setError(messageOf(e))), [base]);
  useEffect(() => {
    load();
    const timer = setInterval(() => { if (!document.hidden) load(); }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [load]);

  const queues = data?.queues ?? [];
  return (
    <div className="min-h-0 flex-1 overflow-auto p-4 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold text-slate-100">Queues</h2>
        <div className="flex gap-2">
          <button onClick={load} className={PLAIN}><ArrowsClockwise size={14} /> Refresh</button>
          <button onClick={create} className={MAIN}><Plus size={14} /> New queue</button>
        </div>
      </div>
      <Problem text={error} />
      {data?.on_hold && <OnHold base={base} onDone={load} />}
      {!data && !error && <p role="status" className="text-sm text-slate-400">Loading...</p>}
      {data && !queues.length && (
        <div className={`${CARD} p-8 text-center`}>
          <QueueIcon size={32} className="mx-auto mb-3 text-slate-500" />
          <p className="text-sm font-medium text-slate-100">Do slow work later, without losing it</p>
          <p className="mx-auto mt-1 max-w-lg text-sm text-slate-400">Your app puts a message in a queue and answers its user at once. A worker picks the message up, and failed messages are tried again. Use it for emails, file processing, AI jobs and calls to other services.</p>
          <button onClick={create} className={`${MAIN} mt-4`}><Plus size={14} /> Create your first queue</button>
        </div>
      )}
      {queues.length > 0 && (
        <div className={`${CARD} overflow-x-auto`}>
          <table className="w-full text-left text-sm">
            <thead><tr className="border-b border-slate-800 text-xs text-slate-400">
              {["Queue", "Waiting", "In progress", "Scheduled", "Oldest waiting"].map((h, i) => <th key={h} className={`px-3 py-2 font-medium ${i ? "text-right" : ""}`}>{h}</th>)}
            </tr></thead>
            <tbody>
              {queues.map((q) => (
                <tr key={q.name} onClick={() => open(q.name)} className="cursor-pointer border-b border-slate-800/50 hover:bg-slate-800/30">
                  <td className="px-3 py-2.5">
                    <div className="flex flex-wrap items-center gap-2"><button onClick={() => open(q.name)} className="font-medium text-slate-100 hover:text-accent-300">{q.name}</button><Badges queue={q} /></div>
                    {q.description && <p className="mt-0.5 text-sm text-slate-400">{q.description}</p>}
                  </td>
                  {[q.counts.waiting, q.counts.in_progress, q.counts.scheduled].map((n, i) => <td key={i} className="px-3 py-2.5 text-right tabular-nums text-slate-200">{n.toLocaleString()}</td>)}
                  <td className="px-3 py-2.5 text-right text-slate-200">{q.counts.waiting ? duration(q.counts.oldest_waiting_seconds) : "None"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// ─── Create and settings ─────────────────────────────────────────────────────

const DEFAULTS: Settings = {
  lease_seconds: 30, attempt_limit_seconds: 900, max_attempts: 5, retry_delay_seconds: 5, retry_delay_max_seconds: 3600,
  message_ttl_seconds: 14 * 86_400, done_retention_seconds: 3 * 86_400, dead_retention_seconds: 30 * 86_400, max_waiting: 1_000_000,
};

function SettingsFields({ value, ordered, onChange }: { value: Settings; ordered: boolean; onChange: (v: Settings) => void }) {
  const set = (key: keyof Settings) => (n: number) => onChange({ ...value, [key]: n });
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <Field label="Attempts" hint="After the last one fails, the message is dead."><input type="number" min="1" max="100" value={value.max_attempts} onChange={(e) => set("max_attempts")(Number(e.target.value))} className={INPUT} /></Field>
      <DurationField label="Lease" hint="How long a worker has a message before it must finish or extend." seconds={value.lease_seconds} onChange={set("lease_seconds")} />
      <DurationField label="First retry after" hint="Doubles after every failure." seconds={value.retry_delay_seconds} onChange={set("retry_delay_seconds")} />
      <DurationField label="Longest wait between retries" seconds={value.retry_delay_max_seconds} onChange={set("retry_delay_max_seconds")} />
      <DurationField label="Longest attempt" hint="Even with extended leases." seconds={value.attempt_limit_seconds} onChange={set("attempt_limit_seconds")} />
      <DurationField label="Keep an unread message for" hint="After that it is dead." seconds={value.message_ttl_seconds} onChange={set("message_ttl_seconds")} />
      <DurationField label="Keep finished messages for" seconds={value.done_retention_seconds} onChange={set("done_retention_seconds")} />
      {!ordered && value.dead_retention_seconds !== null && <DurationField label="Keep dead messages for" seconds={value.dead_retention_seconds} onChange={set("dead_retention_seconds")} />}
      <Field label="Most messages waiting" hint="Sending is refused above this."><input type="number" min="1" value={value.max_waiting} onChange={(e) => set("max_waiting")(Number(e.target.value))} className={INPUT} /></Field>
    </div>
  );
}

const sendable = ({ dead_retention_seconds: dead, ...rest }: Settings, ordered: boolean) => (ordered || dead === null ? rest : { ...rest, dead_retention_seconds: dead });

function CreateQueue({ base, back, done }: { base: string; back: () => void; done: (name: string) => void }) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [ordered, setOrdered] = useState(false);
  const [settings, setSettings] = useState(DEFAULTS);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = () => {
    setBusy(true);
    setError("");
    call(base, "POST", { name, description, type: ordered ? "ordered" : "standard", ...sendable(settings, ordered) }).then(() => done(name)).catch((e) => { setError(messageOf(e)); setBusy(false); });
  };
  const choice = (value: boolean, title: string, text: string) => (
    <label className={`flex cursor-pointer gap-3 rounded border p-3 ${ordered === value ? "border-accent-600 bg-accent-600/10" : "border-slate-700"}`}>
      <input type="radio" name="queue-type" checked={ordered === value} onChange={() => setOrdered(value)} className="mt-1 accent-accent-500" />
      <span><span className="block text-sm font-medium text-slate-100">{title}</span><span className="block text-sm text-slate-400">{text}</span></span>
    </label>
  );
  return (
    <form onSubmit={(e) => { e.preventDefault(); submit(); }} className="min-h-0 flex-1 overflow-auto p-4 space-y-4 max-w-3xl">
      <div className="flex items-center gap-3"><button type="button" onClick={back} className="text-sm text-slate-400 hover:text-slate-200">&larr; Queues</button><h2 className="text-base font-semibold text-slate-100">New queue</h2></div>
      <div className={`${CARD} p-4 space-y-4`}>
        <Field label="Name" hint="Lowercase letters, numbers, - and _. It cannot be changed later."><input value={name} onChange={(e) => setName(e.target.value)} placeholder="emails" required pattern="[a-z0-9][a-z0-9_\-]{0,62}" className={INPUT} autoFocus /></Field>
        <Field label="Description (optional)"><input value={description} onChange={(e) => setDescription(e.target.value)} maxLength={500} className={INPUT} /></Field>
        <fieldset className="grid gap-3 sm:grid-cols-2">
          <legend className="mb-1 text-xs font-medium text-slate-300">Type (cannot be changed later)</legend>
          {choice(false, "Standard", "The fastest. Messages can overtake each other.")}
          {choice(true, "Ordered", "One at a time, in order, for each ordering key, such as a customer.")}
        </fieldset>
        <details>
          <summary className="cursor-pointer text-sm font-medium text-slate-300">Retries, leases and limits</summary>
          <div className="mt-4"><SettingsFields value={settings} ordered={ordered} onChange={setSettings} /></div>
        </details>
        <Problem text={error} />
        <div className="flex gap-2"><button type="submit" disabled={busy || !name} className={MAIN}>{busy ? "Creating..." : "Create queue"}</button><button type="button" onClick={back} className={PLAIN}>Cancel</button></div>
      </div>
    </form>
  );
}

function QueueSettings({ url, queue, reload, back }: { url: string; queue: Queue; reload: () => Promise<void>; back: () => void }) {
  const ordered = queue.type === "ordered";
  const [settings, setSettings] = useState(queue.settings);
  const [description, setDescription] = useState(queue.description);
  const [asking, setAsking] = useState<"" | "purge" | "delete">("");
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const run = (work: Promise<unknown>, text: string) => { setError(""); setNote(""); return work.then(reload).then(() => setNote(text)).catch((e) => setError(messageOf(e))); };
  return (
    <div className="space-y-4 max-w-3xl">
      <div className={`${CARD} p-4 space-y-4`}>
        <Field label="Description"><input value={description} onChange={(e) => setDescription(e.target.value)} maxLength={500} className={INPUT} /></Field>
        <SettingsFields value={settings} ordered={ordered} onChange={setSettings} />
        <p className="text-sm text-slate-400">New values apply to messages sent from now on.{ordered && " An ordered queue keeps its dead messages until you retry or skip them."}</p>
        <Problem text={error} />
        <div className="flex items-center gap-3">
          <button onClick={() => run(call(url, "PATCH", { description, ...sendable(settings, ordered) }), "Saved.")} className={MAIN}>Save changes</button>
          {note && <span role="status" className="text-sm text-emerald-300">{note}</span>}
        </div>
      </div>
      <div className={`${CARD} flex flex-wrap items-center justify-between gap-3 p-4`}>
        <p className="text-sm text-slate-300">{queue.sending_paused ? "New messages are refused." : "Apps can send new messages."}</p>
        <button onClick={() => run(call(url, "PATCH", { sending_paused: !queue.sending_paused }), queue.sending_paused ? "Sending is on." : "Sending is paused.")} className={PLAIN}>{queue.sending_paused ? <Play size={14} /> : <Pause size={14} />}{queue.sending_paused ? "Allow sending" : "Pause sending"}</button>
      </div>
      {asking === "purge" && <ConfirmName name={queue.name} title="Remove every waiting message?" text="Waiting and scheduled messages are removed for good. Messages in progress and dead ones stay." action="Remove waiting messages" onCancel={() => setAsking("")} onConfirm={() => { setAsking(""); run(call(`${url}/purge`, "POST"), "The waiting messages were removed."); }} />}
      {asking === "delete" && <ConfirmName name={queue.name} title="Delete this queue?" text="The queue and all its messages are removed for good. Apps that use it get an error." action="Delete queue" onCancel={() => setAsking("")} onConfirm={() => call(url, "DELETE").then(back).catch((e) => { setAsking(""); setError(messageOf(e)); })} />}
      {!asking && <div className="flex flex-wrap gap-2"><button onClick={() => setAsking("purge")} className={DANGER}>Remove waiting messages</button><button onClick={() => setAsking("delete")} className={DANGER}><Trash size={14} /> Delete queue</button></div>}
    </div>
  );
}

// ─── Delivery to a URL ───────────────────────────────────────────────────────

const PUSH_STATE: Record<Push["state"], [string, string]> = {
  healthy: ["Working", "text-emerald-300"], recovering: ["The last delivery failed. Trying again.", "text-amber-300"],
  backing_off: ["Not answering. Messages wait.", "text-amber-300"], disabled: ["Turned off. Save the URL again to turn it back on.", "text-red-300"],
};

function Delivery({ url, queue, reload }: { url: string; queue: Queue; reload: () => Promise<void> }) {
  const { push } = queue;
  const [target, setTarget] = useState(push?.url ?? "");
  const [timeout, setTimeout_] = useState(push?.timeout_seconds ?? 15);
  const [limit, setLimit] = useState(push?.max_in_flight ?? 5);
  const [secret, setSecret] = useState<{ value: string; until?: string } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const run = (work: Promise<{ signing_secret?: string; old_secret_valid_until?: string }>) => {
    setBusy(true);
    setError("");
    return work.then((d) => { if (d.signing_secret) setSecret({ value: d.signing_secret, until: d.old_secret_valid_until }); return reload(); }).catch((e) => setError(messageOf(e))).finally(() => setBusy(false));
  };
  return (
    <div className="space-y-4 max-w-3xl">
      {secret && <Secret value={secret.value} until={secret.until} onDone={() => setSecret(null)} />}
      <form onSubmit={(e) => { e.preventDefault(); run(call(`${url}/push`, "PUT", { url: target, timeout_seconds: timeout, max_in_flight: limit })); }} className={`${CARD} p-4 space-y-4`}>
        <p className="text-sm text-slate-300">{push ? "Truss sends each message to this URL. An answer of 200 to 299 finishes the message. Anything else is tried again." : "Workers pull messages from this queue. If you would rather receive them, enter a URL and Truss sends each message there."}</p>
        {push && <p className={`text-sm font-medium ${PUSH_STATE[push.state][1]}`}>{PUSH_STATE[push.state][0]}{push.disabled_reason && ` Reason: ${push.disabled_reason}`}{push.state === "backing_off" && push.resumes_at && ` Next try: ${time(push.resumes_at)}.`}</p>}
        <Field label="URL"><input type="url" required value={target} onChange={(e) => setTarget(e.target.value)} placeholder="https://example.com/jobs" className={INPUT} /></Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Wait for an answer (seconds)" hint="1 to 30."><input type="number" min="1" max="30" value={timeout} onChange={(e) => setTimeout_(Number(e.target.value))} className={INPUT} /></Field>
          <Field label="Messages at the same time" hint="1 to 50."><input type="number" min="1" max="50" value={limit} onChange={(e) => setLimit(Number(e.target.value))} className={INPUT} /></Field>
        </div>
        <Problem text={error} />
        <div className="flex flex-wrap gap-2">
          <button type="submit" disabled={busy || !target} className={MAIN}>{push ? "Save" : "Send messages to this URL"}</button>
          {push && <button type="button" disabled={busy} onClick={() => run(call(`${url}/push/rotate-secret`, "POST"))} className={PLAIN}>New signing secret</button>}
          {push && <button type="button" disabled={busy} onClick={() => run(call(`${url}/push`, "DELETE"))} className={DANGER}>Stop sending, let workers pull</button>}
        </div>
      </form>
    </div>
  );
}

// ─── Messages ────────────────────────────────────────────────────────────────

function SendForm({ url, ordered, done }: { url: string; ordered: boolean; done: () => void }) {
  const [body, setBody] = useState('{\n  "hello": "world"\n}');
  const [key, setKey] = useState("");
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const send = () => {
    setError("");
    setNote("");
    let parsed: unknown;
    try { parsed = JSON.parse(body); } catch { setError("The body is not valid JSON."); return; }
    call(`${url}/messages`, "POST", { messages: [{ body: parsed, ...(key ? { ordering_key: key } : {}) }] }).then(() => { setNote("Sent."); done(); }).catch((e) => setError(messageOf(e)));
  };
  return (
    <div className={`${CARD} p-4 space-y-3`}>
      <Field label="Body (JSON)"><textarea value={body} onChange={(e) => setBody(e.target.value)} rows={4} spellCheck={false} className={`${INPUT} font-mono`} /></Field>
      {ordered && <Field label="Ordering key" hint="Messages with the same key are handled in order."><input value={key} onChange={(e) => setKey(e.target.value)} className={INPUT} /></Field>}
      <Problem text={error} />
      <div className="flex items-center gap-3"><button onClick={send} className={MAIN}>Send</button>{note && <span role="status" className="text-sm text-emerald-300">{note}</span>}</div>
    </div>
  );
}

function MessageDetail({ url, id, ordered, changed }: { url: string; id: string; ordered: boolean; changed: () => void }) {
  const [message, setMessage] = useState<Message | null>(null);
  const [error, setError] = useState("");
  const [sure, setSure] = useState(false);
  useEffect(() => { call<{ message: Message }>(`${url}/messages/${id}`).then((d) => setMessage(d.message)).catch((e) => setError(messageOf(e))); }, [url, id]);
  const act = (work: Promise<unknown>) => work.then(changed).catch((e) => setError(messageOf(e)));
  if (!message) return error ? <Problem text={error} /> : <p role="status" className="text-sm text-slate-400">Loading...</p>;
  const remove = ordered && message.state === "dead" ? "Skip this message" : "Delete";
  return (
    <div className="space-y-3">
      <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
        {([["ID", message.id], ["Sent", time(message.sent_at)], ["Attempts", message.reason === "rejected" ? String(message.attempts) : `${message.attempts} of ${message.max_attempts}`], ["Ordering key", message.ordering_key], ["Available from", message.state === "scheduled" ? time(message.available_at) : ""],
          ["Lease ends", time(message.lease_expires_at)], ["Finished", time(message.finished_at)], ["Reason", message.reason && REASONS[message.reason]], ["Error", message.error]] as Array<[string, string | null | undefined]>).filter(([, v]) => v).map(([k, v]) => (
          <div key={k} className="flex min-w-0 gap-2"><dt className="shrink-0 text-slate-400">{k}</dt><dd className="min-w-0 break-words text-slate-200">{v}</dd></div>
        ))}
      </dl>
      <pre className="max-h-64 overflow-auto rounded bg-slate-950 p-3 text-xs text-slate-200"><code>{JSON.stringify(message.body, null, 2)}</code></pre>
      {message.history && message.history.length > 0 && (
        <table className="w-full text-left text-sm">
          <thead><tr className="text-xs text-slate-400">{["Attempt", "When", "Result", "Took"].map((h) => <th key={h} className="py-1 pr-3 font-medium">{h}</th>)}</tr></thead>
          <tbody>{message.history.map((h, i) => (
            <tr key={i} className="border-t border-slate-800/50 align-top text-slate-300">
              <td className="py-1 pr-3">{h.attempt}</td><td className="py-1 pr-3 whitespace-nowrap">{time(h.created_at)}</td>
              <td className="py-1 pr-3 break-words">{h.outcome.replaceAll("_", " ")}{h.status_code ? `, HTTP ${h.status_code}` : ""}{h.error ? `: ${h.error}` : ""}</td><td className="py-1">{h.duration_ms != null ? `${h.duration_ms} ms` : ""}</td>
            </tr>
          ))}</tbody>
        </table>
      )}
      <Problem text={error} />
      <div className="flex gap-2">
        {message.state === "dead" && <button onClick={() => act(call(`${url}/redrive`, "POST", { ids: [id] }))} className={MAIN}><ArrowClockwise size={14} /> Try again</button>}
        {message.state !== "in_progress" && (sure
          ? <button onClick={() => act(call(`${url}/messages/${id}`, "DELETE"))} className={DANGER}>Yes, remove it for good</button>
          : <button onClick={() => setSure(true)} className={DANGER}>{remove}</button>)}
      </div>
    </div>
  );
}

function Messages({ url, queue, reload }: { url: string; queue: Queue; reload: () => Promise<void> }) {
  const [state, setState] = useState<State>(queue.counts.dead ? "dead" : "waiting");
  const [pages, setPages] = useState<{ messages: Message[]; next: string | null } | null>(null);
  const [openId, setOpenId] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [progress, setProgress] = useState("");
  const stop = useRef(false);
  const latest = useRef(0);

  const load = useCallback((cursor?: string) => {
    const turn = ++latest.current;
    return call<{ messages: Message[]; next_cursor: string | null }>(`${url}/messages?state=${state}${cursor ? `&cursor=${cursor}` : ""}`)
      .then((d) => { if (turn === latest.current) { setPages((p) => ({ messages: cursor && p ? [...p.messages, ...d.messages] : d.messages, next: d.next_cursor })); setError(""); } })
      .catch((e) => { if (turn === latest.current) setError(messageOf(e)); });
  }, [url, state]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => () => { stop.current = true; }, []);

  const changed = () => { setOpenId(""); load(); reload(); };
  const retryAll = async () => {
    stop.current = false;
    let sent = 0;
    try {
      for (;;) {
        const r = await call<{ resent: number; remaining: number }>(`${url}/redrive`, "POST", { limit: 500 });
        sent += r.resent;
        setProgress(`${sent.toLocaleString()} sent again, ${r.remaining.toLocaleString()} to go`);
        if (!r.resent || !r.remaining || stop.current) break;
      }
    } catch (e) { setError(messageOf(e)); }
    setProgress("");
    changed();
  };
  const count = (s: State) => (s === "done" ? null : queue.counts[s]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div role="tablist" aria-label="Messages by state" className="flex flex-wrap gap-1">
          {STATES.map((s) => (
            <button key={s.id} role="tab" aria-selected={state === s.id} onClick={() => { if (s.id !== state) { setPages(null); setOpenId(""); setState(s.id); } }} className={`rounded px-3 py-1.5 text-sm font-medium ${state === s.id ? "bg-slate-800 text-slate-100" : "text-slate-400 hover:text-slate-200"}`}>
              {s.label}{count(s.id) !== null && <span className={`ml-1.5 tabular-nums ${s.id === "dead" && count(s.id) ? "text-red-300" : ""}`}>{count(s.id)!.toLocaleString()}</span>}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {progress && <span role="status" className="text-sm text-slate-300">{progress}</span>}
          {progress ? <button onClick={() => { stop.current = true; }} className={PLAIN}>Stop</button> : state === "dead" && Boolean(pages?.messages.length) && <button onClick={retryAll} className={MAIN}><ArrowClockwise size={14} /> Try all again</button>}
          <button onClick={() => { load(); reload(); }} className={PLAIN}><ArrowsClockwise size={14} /> Refresh</button>
          <button onClick={() => setSending(!sending)} aria-expanded={sending} className={PLAIN}><PaperPlaneTilt size={14} /> Send a message</button>
        </div>
      </div>
      {sending && <SendForm url={url} ordered={queue.type === "ordered"} done={() => { load(); reload(); }} />}
      <Problem text={error} />
      {!pages && !error && <p role="status" className="text-sm text-slate-400">Loading...</p>}
      {pages && !pages.messages.length && <p className={`${CARD} p-6 text-center text-sm text-slate-400`}>{EMPTY[state]}</p>}
      {pages && pages.messages.length > 0 && (
        <ul className={`${CARD} divide-y divide-slate-800`}>
          {pages.messages.map((m) => (
            <li key={m.id}>
              <button onClick={() => setOpenId(openId === m.id ? "" : m.id)} aria-expanded={openId === m.id} className="flex w-full flex-wrap items-center gap-x-4 gap-y-1 px-3 py-2.5 text-left hover:bg-slate-800/30">
                <code className="min-w-0 flex-1 basis-64 truncate text-xs text-slate-200">{m.preview}</code>
                {m.ordering_key && <span className="rounded bg-slate-800 px-1.5 py-0.5 text-xs font-medium text-slate-300">{m.ordering_key}</span>}
                {m.reason && <span className="text-xs font-medium text-red-300">{REASONS[m.reason] ?? m.reason}</span>}
                <span className="text-xs font-medium text-slate-400">{m.state === "scheduled" ? `From ${time(m.available_at)}` : time(m.sent_at)}</span>
              </button>
              {openId === m.id && <div className="border-t border-slate-800/50 px-3 py-3"><MessageDetail url={url} id={m.id} ordered={queue.type === "ordered"} changed={changed} /></div>}
            </li>
          ))}
        </ul>
      )}
      {pages?.next && <button onClick={() => load(pages.next!)} className={PLAIN}>Show more</button>}
    </div>
  );
}

// ─── One queue ───────────────────────────────────────────────────────────────

function QueueDetail({ base, name, back }: { base: string; name: string; back: () => void }) {
  const url = `${base}/${encodeURIComponent(name)}`;
  const [queue, setQueue] = useState<Queue | null>(null);
  const [tab, setTab] = useState<"messages" | "delivery" | "settings">("messages");
  const [error, setError] = useState("");
  const load = useCallback(() => call<{ queue: Queue }>(url).then((d) => { setQueue(d.queue); setError(""); }).catch((e) => setError(messageOf(e))), [url]);
  useEffect(() => {
    load();
    const timer = setInterval(() => { if (!document.hidden) load(); }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [load]);
  const pause = () => queue && call(url, "PATCH", { delivery_paused: !queue.delivery_paused }).then(load).catch((e) => setError(messageOf(e)));

  return (
    <div className="min-h-0 flex-1 overflow-auto p-4 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2"><button onClick={back} className="text-sm text-slate-400 hover:text-slate-200">&larr; Queues</button><h2 className="text-base font-semibold text-slate-100">{name}</h2>{queue && <Badges queue={queue} />}</div>
        {queue && <button onClick={pause} className={PLAIN}>{queue.delivery_paused ? <Play size={14} /> : <Pause size={14} />}{queue.delivery_paused ? "Resume delivery" : "Pause delivery"}</button>}
      </div>
      {queue?.description && <p className="text-sm text-slate-400">{queue.description}</p>}
      <Problem text={error} />
      {queue && (
        <>
          <div role="tablist" aria-label="Queue" className="flex gap-1 border-b border-slate-800">
            {([["messages", "Messages"], ["delivery", "Delivery"], ["settings", "Settings"]] as const).map(([id, label]) => (
              <button key={id} role="tab" aria-selected={tab === id} onClick={() => setTab(id)} className={`-mb-px border-b-2 px-3 py-2 text-sm font-medium ${tab === id ? "border-accent-500 text-slate-100" : "border-transparent text-slate-400 hover:text-slate-200"}`}>{label}</button>
            ))}
          </div>
          {tab === "messages" && <Messages url={url} queue={queue} reload={load} />}
          {tab === "delivery" && <Delivery url={url} queue={queue} reload={load} />}
          {tab === "settings" && <QueueSettings url={url} queue={queue} reload={load} back={back} />}
        </>
      )}
    </div>
  );
}

// ─── Panels ──────────────────────────────────────────────────────────────────

interface Bag { apiBaseUrl: string; editorTheme: string; queuesView: QueuesView; setQueuesView: (v: QueuesView) => void; selectedQueue: string; setSelectedQueue: (name: string) => void }

export function renderQueuesMain({ apiBaseUrl, editorTheme, queuesView, setQueuesView, selectedQueue, setSelectedQueue }: Bag) {
  const base = `${apiBaseUrl}/api/queues`;
  const open = (name: string) => { setSelectedQueue(name); setQueuesView("detail"); };
  const back = () => { setSelectedQueue(""); setQueuesView("list"); };
  if (queuesView === "create") return <CreateQueue base={base} back={back} done={open} />;
  if (queuesView === "detail" && selectedQueue) return <QueueDetail key={selectedQueue} base={base} name={selectedQueue} back={back} />;
  if (queuesView === "developer") {
    return (
      <div className="min-h-0 flex-1 overflow-auto p-4" style={{ maxWidth: 1200 }}>
        <DeveloperSDK title="Use queues from your app" description="Send messages, run a worker, send from SQL in the same transaction as your data, or receive messages at a URL." editorTheme={editorTheme} module="queues" placeholders={{ baseUrl: apiBaseUrl || "http://localhost:8787" }} />
      </div>
    );
  }
  return <QueueList base={base} open={open} create={() => setQueuesView("create")} />;
}

export function renderQueuesPaneB({ queuesView, setQueuesView, setSelectedQueue }: Bag) {
  const item = (active: boolean, view: QueuesView, label: string, icon: ReactNode) => (
    <button onClick={() => { setSelectedQueue(""); setQueuesView(view); }} className={`truss-btn truss-nav-btn w-full rounded border px-2 py-2 text-left text-xs ${active ? "border-slate-600 bg-slate-800 text-slate-100" : "border-slate-800 bg-slate-950 text-slate-400 hover:bg-slate-900"}`}>
      <span className="inline-flex items-center gap-1.5">{icon}{label}</span>
    </button>
  );
  return (
    <div className="space-y-2">
      {item(queuesView !== "developer", "list", "All queues", <QueueIcon size={18} weight="regular" />)}
      {item(queuesView === "developer", "developer", "Developer", <Code size={18} weight="regular" />)}
    </div>
  );
}
