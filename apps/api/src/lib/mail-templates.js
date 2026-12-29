// The emails an administrator can reword. Bodies are plain text, so nothing put into them can become HTML.
import { getPool } from "./state.js";
import { getSettingsConfig, upsertSettingsKey } from "./internal.js";
import { escapeHtml, htmlWrap, PUBLIC_URL, sendEmail } from "./email.js";

const KEY = "email_templates";
const MAX_SUBJECT = 200;
const MAX_BODY = 5000;

export const TEMPLATES = {
  verification_code: {
    variables: { code: "The code", link: "Opens the page that confirms the address", app_name: "Your app name", email: "Who the email is for" },
    needs: ["code", "link"],
    subject: "Verify your email address",
    body: "Hi,\n\nOpen this page to verify your email address: {{link}}\n\nIf the page asks for a code, enter {{code}}.\n\nIf you did not expect this email, you can ignore it.",
  },
  recovery_code: {
    variables: { code: "The code", link: "Opens the reset page, only in emails an administrator sends", app_name: "Your app name", email: "Who the email is for" },
    needs: ["code"],
    subject: "Reset your password",
    body: "Hi,\n\nEnter this code to reset your password: {{code}}\n\nOpen this page to enter it: {{link}}\n\nIf you did not ask for this, you can ignore this email.",
  },
  invitation: {
    variables: { link: "Opens the invitation", inviter: "Who sent it", organization: "The organization", app_name: "Your app name", email: "Who the email is for" },
    needs: ["link"],
    subject: "{{inviter}} invited you to {{organization}}",
    body: "Hi,\n\n{{inviter}} invited you to {{organization}} in {{app_name}}.\n\nCreate your account, or sign in, to join: {{link}}",
  },
};

const VARIABLE = /\{\{\s*\.?(\w+)\s*\}\}/g;
const namesIn = (text) => [...text.matchAll(VARIABLE)].map((m) => m[1]);
const bad = (message) => Object.assign(new Error(message), { status: 400, isAnswer: true });

/** Checks templates sent by the console. Throws with a message for the user. */
export function cleanTemplates(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw bad("templates must be an object.");
  const clean = {};
  for (const [name, value] of Object.entries(input)) {
    const known = Object.hasOwn(TEMPLATES, name) ? TEMPLATES[name] : null;
    if (!known) throw bad(`There is no template called ${name.slice(0, 40)}.`);
    const { subject, body } = value || {};
    if (typeof subject !== "string" || !subject.trim() || subject.length > MAX_SUBJECT || /[\r\n]/.test(subject)) throw bad(`The subject must be one line of 1 to ${MAX_SUBJECT} characters.`);
    if (typeof body !== "string" || !body.trim() || body.length > MAX_BODY) throw bad(`The body must have 1 to ${MAX_BODY} characters.`);
    const unknown = [...namesIn(subject), ...namesIn(body)].find((v) => !Object.hasOwn(known.variables, v));
    if (unknown) throw bad(`{{${unknown}}} is not available in this email.`);
    if (!known.needs.some((v) => namesIn(body).includes(v))) throw bad(`The body must contain ${known.needs.map((v) => `{{${v}}}`).join(" or ")}.`);
    clean[name] = { subject: subject.trim(), body };
  }
  return clean;
}

async function saved() {
  try { return cleanTemplates(JSON.parse((await getSettingsConfig(null))[KEY] || "{}")); } catch { return {}; }
}

export async function saveTemplates(templates) {
  const { rows } = await getPool().query(`select value from truss_internal.billing_config where key = $1 and tenant_id is null`, [KEY]);
  let current = {};
  try { current = JSON.parse(rows[0]?.value || "{}"); } catch { /* start again */ }
  await upsertSettingsKey(KEY, JSON.stringify({ ...current, ...templates }));
}

export const resetTemplates = () => getPool().query(`delete from truss_internal.billing_config where key = $1 and tenant_id is null`, [KEY]);

export async function templatesForEditing() {
  const defaults = Object.fromEntries(Object.entries(TEMPLATES).map(([k, { subject, body }]) => [k, { subject, body }]));
  const variables = Object.fromEntries(Object.entries(TEMPLATES).map(([k, t]) => [k, t.variables]));
  return { templates: { ...defaults, ...(await saved()) }, defaults, variables };
}

/** Fills in a template. A line whose values are all empty is left out. */
export function renderTemplate({ subject, body }, values) {
  const fill = (text, escape = (value) => String(value)) => text.replace(VARIABLE, (_, name) => escape(values[name] ?? "", name));
  const asHtml = (value, name) => (name === "link" ? `<a href="${escapeHtml(value)}">${escapeHtml(value)}</a>` : escapeHtml(value));
  const lines = body.split(/\r?\n/).filter((line) => {
    const names = namesIn(line);
    return !names.length || names.some((name) => values[name]);
  });
  const text = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  // Escape the wording first; the braces are not touched by that.
  const paragraphs = escapeHtml(text).split(/\n{2,}/).map((p) => `<p>${fill(p.replaceAll("\n", "<br>"), asHtml)}</p>`);
  return { subject: fill(subject).replace(/[\r\n]+/g, " "), text: fill(text), html: htmlWrap(paragraphs.join(""), { reply: false }) };
}

export async function sendTemplate(name, to, values) {
  const template = { ...TEMPLATES[name], ...(await saved())[name] };
  const app_name = (await getSettingsConfig(null)).project_name || "Truss";
  return sendEmail({ to, ...renderTemplate(template, { app_name, email: to, ...values }) });
}

/** Sends a message Ory Kratos handed to us, reworded when it is one of ours. */
export async function sendForKratos({ recipient, template_type: type, template_data: data = {}, subject, body }) {
  if (type === "recovery_code_valid") return sendTemplate("recovery_code", recipient, { code: data.recovery_code });
  if (type === "verification_code_valid") {
    // Ory Kratos links to its own address, which is not open to browsers here.
    const query = new URL(data.verification_url).searchParams;
    const link = `${PUBLIC_URL}/verification?${new URLSearchParams({ flow: query.get("flow") || "", code: data.verification_code })}`;
    return sendTemplate("verification_code", recipient, { code: data.verification_code, link });
  }
  if (typeof subject !== "string" || typeof body !== "string") return { success: false, error: "This message has no text." };
  return sendEmail({ to: recipient, subject, text: body, html: htmlWrap(`<p>${escapeHtml(body.trim()).replaceAll("\n", "<br>")}</p>`, { reply: false }) });
}
