export const EMAIL_OFF_ERROR = "Email is not configured on this server, so no code can be sent. Ask your administrator to set SMTP_HOST.";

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
