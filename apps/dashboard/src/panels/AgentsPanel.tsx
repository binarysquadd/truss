// AgentsPanel.tsx: the page where a user approves an AI agent, and the list of connected agents.
import { useCallback, useEffect, useState } from "react";
import { ArrowRight, Check, Copy, Desktop, Robot, Warning } from "@phosphor-icons/react";
import { connectQuery, forgetConnectQuery } from "../connectQuery";
import { apiFetch } from "../types";

type Area = "database" | "diagnostics" | "queues" | "auth" | "platform";
type Level = "off" | "read" | "write";
type Permissions = Record<Area, Level>;

const LEVELS: Level[] = ["off", "read", "write"];
const LEVEL_LABEL: Record<Level, string> = { off: "Off", read: "Read", write: "Write" };

interface AreaText { id: Area; label: string; off: string; read: (admin: boolean) => string; write: (admin: boolean) => string; sensitive?: string }
const AREAS: AreaText[] = [
  {
    id: "database", label: "Database", off: "No access to tables or rows.",
    read: () => "See every table and every row in this organization's database. Cannot change anything.",
    write: () => "Also add, change and delete rows, and call functions. Cannot create, change or drop tables.",
  },
  {
    id: "diagnostics", label: "Diagnostics", off: "No access to health information.",
    read: () => "See slow queries, locks, connections and health advice. The text of queries can contain data.",
    write: () => "The same as Read. There is nothing to change here.",
  },
  {
    id: "queues", label: "Queues", off: "No access to queues or messages.",
    read: () => "See every queue and the contents of its messages.",
    write: () => "Also create queues, send and handle messages, and send dead ones again. Cannot set a URL, or delete or empty a queue.",
  },
  {
    id: "auth", label: "Auth", off: "No access to API keys or users.",
    read: (admin) => `List API keys, never their secrets.${admin ? " As you are a server admin: also all users with their email addresses, and sign-in apps." : ""}`,
    write: (admin) => `Also revoke API keys.${admin ? " As you are a server admin: also delete sign-in apps." : ""}`,
    sensitive: "Sensitive: with Write, the agent can cut off apps that use your API keys.",
  },
  {
    id: "platform", label: "Platform", off: "No access to project settings.",
    read: (admin) => `See the project, webhooks, backups and audit log.${admin ? " As you are a server admin: also all storage buckets and server usage." : ""}`,
    write: () => "Also rename the project, and pause or resume it.",
    sensitive: "Sensitive: with Write, the agent can pause your project.",
  },
];

// ---------------------------------------------------------------------------
// Approval page
// ---------------------------------------------------------------------------
interface ConnectInfo {
  app: { name: string; redirect_host: string; on_this_computer: boolean; published_by: string | null };
  email: string;
  is_admin: boolean;
  projects: Array<{ id: string; name: string; org: string | null; role: string; max: Permissions }>;
  defaults: Permissions;
}

const atMost = (level: Level, max: Level): Level => (LEVELS.indexOf(level) <= LEVELS.indexOf(max) ? level : max);

function PermissionRow({ area, value, max, admin, onChange }: { area: AreaText; value: Level; max: Level; admin: boolean; onChange: (level: Level) => void }) {
  const text = value === "off" ? area.off : area[value](admin);
  return (
    <fieldset className="border-t border-slate-800 px-5 py-4">
      <legend className="sr-only">{area.label}</legend>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <span className="text-sm font-medium text-slate-100" aria-hidden="true">{area.label}</span>
        <div className="flex rounded-lg border border-slate-700 overflow-hidden">
          {LEVELS.map((level) => {
            const allowed = LEVELS.indexOf(level) <= LEVELS.indexOf(max);
            const look = value === level
              ? level === "off" ? "bg-slate-800 text-slate-100" : "bg-accent-600 text-white"
              : allowed ? "text-slate-300 hover:bg-slate-800 cursor-pointer" : "text-slate-600 line-through cursor-not-allowed";
            return (
              <label key={level} title={allowed ? undefined : "Your role does not allow this"} className={`relative px-4 py-2 text-xs font-medium transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-inset has-[:focus-visible]:ring-accent-300 ${look}`}>
                <input
                  type="radio" name={`permission-${area.id}`} value={level} checked={value === level} disabled={!allowed}
                  onChange={() => onChange(level)} aria-describedby={`about-${area.id}`} className="sr-only"
                />
                {LEVEL_LABEL[level]}
              </label>
            );
          })}
        </div>
      </div>
      <p id={`about-${area.id}`} aria-live="polite" className="mt-2 text-sm text-slate-400">{text}</p>
      {area.sensitive && (
        <p className={`mt-1.5 flex items-start gap-1.5 text-xs font-medium ${value === "write" ? "text-amber-300" : "text-slate-500"}`}>
          <Warning size={14} weight="regular" className="mt-px shrink-0" />{area.sensitive}
        </p>
      )}
    </fieldset>
  );
}

export function ConnectScreen({ apiBaseUrl, onSignOut }: { apiBaseUrl: string; onSignOut: () => void }) {
  const [info, setInfo] = useState<ConnectInfo | null>(null);
  const [error, setError] = useState("");
  const [projectId, setProjectId] = useState("");
  const [chosen, setChosen] = useState<Permissions | null>(null);
  const [busy, setBusy] = useState<"" | "approve" | "cancel">("");

  useEffect(() => {
    apiFetch(`${apiBaseUrl}/api/agents/connect${connectQuery}`)
      .then(async (r) => {
        const data = await r.json();
        if (!r.ok) throw new Error(data.error || "This request could not be loaded.");
        setInfo(data);
        setChosen(data.defaults);
        setProjectId(data.projects[0]?.id || "");
      })
      .catch((e) => setError(e.message));
  }, [apiBaseUrl]);

  const project = info?.projects.find((p) => p.id === projectId);
  const permissions = project && chosen
    ? Object.fromEntries(AREAS.map((a) => [a.id, atMost(chosen[a.id], project.max[a.id])])) as Permissions
    : null;
  const nothing = !permissions || AREAS.every((a) => permissions[a.id] === "off");

  const answer = async (approve: boolean) => {
    setBusy(approve ? "approve" : "cancel");
    setError("");
    try {
      const r = await apiFetch(`${apiBaseUrl}/api/agents/connect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ request: Object.fromEntries(new URLSearchParams(connectQuery || "")), approve, project_id: projectId, permissions }),
      });
      const data = await r.json();
      if (!r.ok || !data.redirect_to) throw new Error(data.error || "The connection could not be made.");
      forgetConnectQuery();
      window.location.assign(data.redirect_to);
    } catch (e) {
      setError(e instanceof Error ? e.message : "The connection could not be made.");
      setBusy("");
    }
  };

  if (!info) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-slate-950 p-4">
        {error ? (
          <div role="alert" className="max-w-sm rounded-lg border border-red-900/50 bg-red-950/20 p-6 text-center">
            <h1 className="mb-2 text-sm font-medium text-red-300">This app could not be connected</h1>
            <p className="text-sm text-slate-400">{error}</p>
            <a href="/" onClick={forgetConnectQuery} className="mt-4 inline-block text-sm text-slate-300 underline">Go to the console</a>
          </div>
        ) : (
          <p role="status" className="text-sm text-slate-500">Loading...</p>
        )}
      </main>
    );
  }

  const { app } = info;
  return (
    <main className="flex min-h-screen items-center justify-center bg-slate-950 p-3 sm:p-6">
      <div className="w-full max-w-lg">
        <p className="mb-4 text-center text-lg font-bold tracking-tight text-slate-100">truss</p>
        <div className="overflow-hidden rounded-lg border border-slate-800 bg-slate-900/60">
          <div className="h-1 bg-gradient-to-r from-accent-600 to-accent-400" />
          <div className="p-5">
            <h1 className="text-base font-semibold text-slate-100 break-words">Allow <span>{app.name}</span> to use Truss?</h1>
            <p className="mt-1 text-sm text-slate-400 break-words">Signed in as {info.email}. <button type="button" onClick={onSignOut} className="underline hover:text-slate-200">Use another account</button></p>

            <div className="mt-4 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-sm text-slate-300">
              <p className="flex items-start gap-2 font-medium text-amber-300">
                <Warning size={16} weight="regular" className="mt-0.5 shrink-0" />
                <span>Truss has not verified this app. It chose the name "{app.name}" itself.</span>
              </p>
              <p className="mt-2 flex items-start gap-2">
                {app.on_this_computer ? <Desktop size={16} weight="regular" className="mt-0.5 shrink-0" /> : <ArrowRight size={16} weight="regular" className="mt-0.5 shrink-0" />}
                <span className="min-w-0 [overflow-wrap:anywhere]">Access goes to <strong className="text-slate-100">{app.redirect_host}</strong>{app.on_this_computer ? ", an app on this computer." : "."}{app.published_by && <> Its details are published by <strong className="text-slate-100">{app.published_by}</strong>.</>}</span>
              </p>
              <p className="mt-2">Approve only if you started this connection yourself.</p>
            </div>

            {info.projects.length > 1 ? (
              <label className="mt-4 block text-sm text-slate-300">
                Project
                <select value={projectId} onChange={(e) => setProjectId(e.target.value)} className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 focus:border-accent-500 focus:outline-none focus:ring-1 focus:ring-accent-500">
                  {info.projects.map((p) => <option key={p.id} value={p.id}>{p.org ? `${p.org} / ${p.name}` : p.name}</option>)}
                </select>
              </label>
            ) : project ? (
              <p className="mt-4 text-sm text-slate-300">Project: <strong className="text-slate-100">{project.org ? `${project.org} / ${project.name}` : project.name}</strong></p>
            ) : (
              <p role="alert" className="mt-4 text-sm text-amber-300">You have no project yet. Create one in the console, then connect again.</p>
            )}
          </div>

          {project && permissions && AREAS.map((area) => (
            <PermissionRow key={area.id} area={area} value={permissions[area.id]} max={project.max[area.id]} admin={info.is_admin} onChange={(level) => setChosen({ ...permissions, [area.id]: level })} />
          ))}

          <div className="border-t border-slate-800 p-5">
            <p className="text-sm text-slate-400">The agent can never do more than you can. Remove it at any time under Settings, AI Agents.</p>
            {error && <p role="alert" className="mt-3 text-sm text-red-300">{error}</p>}
            <div className="mt-4 flex gap-3">
              <button type="button" onClick={() => answer(false)} disabled={busy !== ""} className="flex-1 rounded-lg border border-slate-700 bg-slate-800 px-4 py-2.5 text-sm font-medium text-slate-200 hover:bg-slate-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-400">
                {busy === "cancel" ? "Cancelling..." : "Cancel"}
              </button>
              <button type="button" onClick={() => answer(true)} disabled={busy !== "" || nothing} className="flex-1 rounded-lg border border-accent-600 bg-accent-600 px-4 py-2.5 text-sm font-medium text-white hover:bg-accent-500 disabled:cursor-not-allowed disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-400">
                {busy === "approve" ? "Connecting..." : "Approve"}
              </button>
            </div>
            {project && nothing && <p className="mt-2 text-xs font-medium text-slate-400">Choose Read or Write for at least one area.</p>}
          </div>
        </div>
      </div>
    </main>
  );
}

// ---------------------------------------------------------------------------
// Settings: connected agents
// ---------------------------------------------------------------------------
interface Agent {
  id: string; name: string; redirect_host: string; permissions: Permissions; created_at: string; last_used_at: string | null;
  approved_by: string | null; project: string; org: string | null;
}

const when = (value: string | null) => (value ? new Date(value).toLocaleString() : "Never");

export function AgentsView({ apiBaseUrl }: { apiBaseUrl: string }) {
  const [agents, setAgents] = useState<Agent[] | null>(null);
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  const [removing, setRemoving] = useState("");
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    setError("");
    try {
      const r = await apiFetch(`${apiBaseUrl}/api/agents`);
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || "Connected agents could not be loaded.");
      setAgents(data.agents);
      setUrl(data.url);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Connected agents could not be loaded.");
    }
  }, [apiBaseUrl]);
  useEffect(() => { load(); }, [load]);

  const remove = async (agent: Agent) => {
    if (!window.confirm(`Remove ${agent.name}? It loses access at once and has to ask again.`)) return;
    setRemoving(agent.id);
    setError("");
    try {
      const r = await apiFetch(`${apiBaseUrl}/api/agents/${agent.id}`, { method: "DELETE" });
      if (!r.ok && r.status !== 404) throw new Error((await r.json()).error || "The agent could not be removed.");
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "The agent could not be removed.");
    }
    setRemoving("");
  };

  const command = `claude mcp add --transport http truss ${url}`;
  return (
    <div className="min-h-0 w-full flex-1 space-y-4 overflow-auto p-5">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-medium text-slate-100">AI Agents</h2>
          <p className="mt-0.5 text-sm text-slate-400">Agents that were approved in the browser, and what each one may do.</p>
        </div>
        <button type="button" onClick={load} className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-800">Refresh</button>
      </div>

      {error && <p role="alert" className="rounded-lg border border-red-900/50 bg-red-950/20 p-3 text-sm text-red-300">{error}</p>}

      {url && (
        <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-5">
          <p className="text-sm text-slate-300">Connect Claude Code with one line. Your browser opens and you choose the permissions.</p>
          <div className="mt-3 flex items-center gap-2">
            <code className="min-w-0 flex-1 select-all break-all rounded-lg bg-slate-950 px-3 py-2 font-mono text-xs text-slate-100">{command}</code>
            <button type="button" onClick={() => { navigator.clipboard.writeText(command); setCopied(true); setTimeout(() => setCopied(false), 2000); }} className="flex shrink-0 items-center gap-1.5 rounded-lg bg-slate-800 px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700">
              {copied ? <><Check size={13} weight="regular" /> Copied</> : <><Copy size={13} weight="regular" /> Copy</>}
            </button>
          </div>
          <p className="mt-3 text-sm text-slate-400">Other MCP apps: use the address <span className="break-all font-mono text-xs text-slate-300">{url}</span></p>
        </div>
      )}

      {agents?.length === 0 && (
        <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-8 text-center">
          <Robot size={24} weight="regular" className="mx-auto text-slate-500" />
          <p className="mt-2 text-sm text-slate-400">No agents are connected.</p>
        </div>
      )}

      {agents?.map((agent) => (
        <section key={agent.id} aria-label={agent.name} className="rounded-xl border border-slate-800 bg-slate-900/60 p-5">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <h3 className="break-words text-sm font-medium text-slate-100">{agent.name}</h3>
              <p className="mt-0.5 break-all text-xs font-medium text-slate-400">{agent.redirect_host} · {agent.org ? `${agent.org} / ${agent.project}` : agent.project}</p>
            </div>
            <button type="button" onClick={() => remove(agent)} disabled={removing === agent.id} className="shrink-0 rounded-lg border border-red-900/50 px-3 py-1.5 text-xs font-medium text-red-400 hover:bg-red-950/30">
              {removing === agent.id ? "Removing..." : "Remove"}
            </button>
          </div>
          <ul className="mt-3 flex flex-wrap gap-2">
            {AREAS.map(({ id, label }) => {
              const level = agent.permissions[id];
              const look = level === "write" ? "border-amber-500/30 bg-amber-500/10 text-amber-300" : level === "read" ? "border-slate-700 bg-slate-800 text-slate-200" : "border-slate-800 text-slate-500";
              return <li key={id} className={`rounded border px-2 py-1 text-xs font-medium ${look}`}>{label}: {LEVEL_LABEL[level]}</li>;
            })}
          </ul>
          <dl className="mt-3 grid gap-x-6 gap-y-1 text-xs font-medium text-slate-400 sm:grid-cols-3">
            <div><dt className="inline text-slate-500">Approved by </dt><dd className="inline break-all">{agent.approved_by || "a deleted account"}</dd></div>
            <div><dt className="inline text-slate-500">Approved on </dt><dd className="inline">{when(agent.created_at)}</dd></div>
            <div><dt className="inline text-slate-500">Last used </dt><dd className="inline">{when(agent.last_used_at)}</dd></div>
          </dl>
        </section>
      ))}
    </div>
  );
}
