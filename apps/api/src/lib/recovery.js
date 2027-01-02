export const EMAIL_OFF_ERROR = "Email is not configured on this server, so no code can be sent. Ask your administrator to set it up.";

// Compose and Helm always pass SMTP_HOST. When it is absent, Kratos is run by someone else and may have its own mail server.
export const emailOff = (env = process.env) => env.SMTP_HOST !== undefined && env.SMTP_HOST.trim() === "";

/** Turns Kratos' answer to a recovery step into what the console needs: sent, accepted (with a session token) or an error. */
export function recoveryResult(status, data) {
  const token = data?.continue_with?.find((c) => c.action === "set_ory_session_token")?.ory_session_token;
  if (token) return { status: 200, token, body: { state: "passed_challenge" } };
  if (data?.error?.id === "browser_location_change_required") {
    return { status: 502, body: { error: "The code is correct, but this Kratos can only continue in a browser. Set feature_flags.use_continue_with_transitions to true in its configuration." } };
  }
  const message = data?.ui?.messages?.find((m) => m.type === "error")?.text;
  if (message || status >= 400) {
    return { status: status >= 400 ? status : 400, body: { error: message || data?.error?.reason || data?.error?.message || "Recovery request failed" } };
  }
  return { status: 200, body: { state: data?.state } };
}

const nodeValue = (flow, name) => flow?.ui?.nodes?.find((n) => n.attributes?.name === name)?.attributes?.value;
const errorIn = (flow) => [...(flow?.ui?.messages || []), ...(flow?.ui?.nodes || []).flatMap((n) => n.messages || [])].find((m) => m.type === "error")?.text;
const cookiesOf = (res, before = "") => {
  const jar = new Map(before.split("; ").filter(Boolean).map((c) => [c.slice(0, c.indexOf("=")), c]));
  for (const line of res.headers.getSetCookie()) {
    const pair = line.split(";")[0];
    jar.set(pair.slice(0, pair.indexOf("=")), pair);
  }
  return [...jar.values()].join("; ");
};

/**
 * Finishes a recovery an administrator started. Those flows are made for browsers, so this keeps Ory Kratos'
 * cookies here and hands nothing but the result back.
 */
export async function completeRecovery(kratosUrl, { flow, code, password }) {
  const send = async (path, body, cookie = "") => {
    const res = await fetch(`${kratosUrl}/self-service/${path}`, {
      method: body ? "POST" : "GET", redirect: "manual", signal: AbortSignal.timeout(10_000),
      headers: { accept: "application/json", ...(body ? { "content-type": "application/json" } : {}), ...(cookie ? { cookie } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, data: await res.json().catch(() => null), cookie: cookiesOf(res, cookie) };
  };
  const refused = (step, fallback) => ({ status: step.status >= 400 && step.status < 500 ? step.status : 400, error: errorIn(step.data) || fallback });

  const accepted = await send(`recovery?flow=${encodeURIComponent(flow)}`, { method: "code", code });
  const settingsId = accepted.data?.continue_with?.find((c) => c.action === "show_settings_ui")?.flow?.id;
  if (!settingsId) return refused(accepted, "This link or code is no longer valid. Ask for a new one.");
  const settings = await send(`settings/flows?id=${settingsId}`, null, accepted.cookie);
  if (settings.status !== 200) {
    return { status: 409, error: "This account uses two-step verification, so its password cannot be reset here. Ask your administrator to set a new password." };
  }
  const saved = await send(`settings?flow=${settingsId}`, { method: "password", password, csrf_token: nodeValue(settings.data, "csrf_token") }, settings.cookie);
  if (saved.status !== 200 || saved.data?.state !== "success") return refused(saved, "The password was not accepted.");
  return { status: 200, identity: saved.data.identity };
}
