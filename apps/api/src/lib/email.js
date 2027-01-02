import net from "node:net";
import nodemailer from "nodemailer";
import { getPool } from "./state.js";
import { getSettingsConfig } from "./internal.js";
import { emailOff } from "./recovery.js";
import { assertPublicHost, publicLookup } from "./ssrf.js";
import { decryptValue } from "../routes/connections.js";
import logger from "./logger.js";

const log = logger.child({ module: "email" });

let _transporter = null;
let _transporterKey = null;

/** The console's address, without a slash at the end. */
export const PUBLIC_URL = (process.env.TRUSS_PUBLIC_URL || process.env.TRUSS_DASHBOARD_URL || "http://localhost:5173").trim().replace(/\/+$/, "");

/** Mail server settings: the SMTP_* variables, or what an administrator saved in the console. Null when there are none. */
async function smtpSettings(env = process.env) {
  const saved = await getSettingsConfig(null);
  const senderName = (env.SMTP_SENDER_NAME || "").trim() || saved.project_name || "Truss";
  const host = (env.SMTP_HOST || "").trim();
  if (host) {
    return {
      source: "server", senderName, host, port: Number(env.SMTP_PORT || 587),
      user: (env.SMTP_USER || "").trim(), pass: (env.SMTP_PASS || "").trim(),
      from: (env.SMTP_FROM || "").trim() || `noreply@${host}`, plain: env.SMTP_STARTTLS === "false",
    };
  }
  if (!saved.smtp_host) return null;
  return {
    source: "console", senderName, host: saved.smtp_host, port: Number(saved.smtp_port || 587),
    user: saved.smtp_user || "", pass: saved.smtp_pass ? decryptValue(saved.smtp_pass) : "",
    from: saved.smtp_from || `noreply@${saved.smtp_host}`, plain: false,
  };
}

/** Opens a connection to a mail server saved in the console, and refuses an address inside our own network. */
function publicSocket({ host, port }, callback) {
  assertPublicHost(host).then(() => {
    const socket = net.connect({ host, port, lookup: publicLookup, timeout: 10_000 });
    const failed = (err) => { socket.destroy(); callback(err); };
    socket.once("error", failed);
    socket.once("timeout", () => failed(new Error("The mail server did not answer")));
    socket.once("connect", () => {
      socket.removeListener("error", failed);
      socket.setTimeout(0);
      socket.removeAllListeners("timeout");
      callback(null, { connection: socket });
    });
  }, callback);
}

function transporterFor(settings) {
  const key = JSON.stringify(settings);
  if (_transporter && _transporterKey === key) return _transporter;
  _transporter?.close();
  const { source, host, port, user, pass, plain } = settings;
  _transporter = nodemailer.createTransport({
    host, port, secure: port === 465, requireTLS: port !== 465 && !plain, ignoreTLS: plain,
    auth: user ? { user, pass } : undefined,
    pool: true, maxConnections: 1, maxMessages: 50, rateDelta: 2000, rateLimit: 5,
    connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 30_000,
    ...(source === "console" ? { getSocket: publicSocket } : {}),
  });
  _transporterKey = key;
  return _transporter;
}

/** Whether mail can be sent, who set it up, and whether Ory Kratos sends its mail through us. */
export async function emailStatus(env = process.env) {
  const settings = await smtpSettings(env);
  return { configured: Boolean(settings), source: settings?.source || null, kratosUsesTemplates: Boolean(env.KRATOS_COURIER_SECRET) };
}

export const isEmailConfigured = async () => (await emailStatus()).configured;

/** True when Ory Kratos certainly cannot send a code by email. */
export async function kratosEmailOff(env = process.env) {
  if (!emailOff(env)) return false;
  const { configured, kratosUsesTemplates } = await emailStatus(env);
  return !(configured && kratosUsesTemplates);
}

/** Sends an email. Answers { success, messageId } or { success: false, error }, and never throws. */
export async function sendEmail({ to, subject, text, html, replyTo }) {
  try {
    const settings = await smtpSettings();
    if (!settings) return { success: false, error: "Email is not set up.", final: true };
    const message = {
      from: { name: settings.senderName, address: settings.from },
      replyTo: replyTo || process.env.SMTP_REPLY_TO || undefined,
      to, subject, text, html,
    };
    let info;
    try {
      info = await transporterFor(settings).sendMail(message);
    } catch (firstErr) {
      if (!firstErr.message?.includes("421") && !firstErr.message?.includes("Too many")) throw firstErr;
      log.warn({ err: firstErr.message }, "Email send retry in 3s");
      await new Promise((r) => setTimeout(r, 3000));
      info = await transporterFor(settings).sendMail(message);
    }
    return { success: true, messageId: info.messageId };
  } catch (err) {
    log.error({ err: err.message }, "Email send error");
    // Wrong login details or a refused address will not get better by trying again.
    return { success: false, error: err.message, final: err.code === "EAUTH" || err.responseCode >= 500 };
  }
}

// ─── Notification choices, one set per person ───

export const NOTIFICATIONS = { security: true, team: true };

export async function notificationChoices(tenantId) {
  const { rows } = await getPool().query(`select value from truss_internal.billing_config where key = 'notifications' and tenant_id = $1`, [tenantId]);
  let saved = {};
  try { saved = JSON.parse(rows[0]?.value || "{}"); } catch { /* use the defaults */ }
  return Object.fromEntries(Object.entries(NOTIFICATIONS).map(([k, on]) => [k, typeof saved[k] === "boolean" ? saved[k] : on]));
}

/** Emails a person about something that happened, unless they turned that kind off. */
export async function notify(tenantId, kind, { subject, lines }) {
  try {
    const { rows: [person] } = await getPool().query(`select email from truss_internal.tenants where id = $1 and status = 'active'`, [tenantId]);
    if (!person?.email?.includes("@") || !(await isEmailConfigured()) || !(await notificationChoices(tenantId))[kind]) return;
    await sendNotice(person.email, subject, lines);
  } catch (err) {
    log.warn({ err: err.message, tenantId, kind }, "could not send a notification");
  }
}

// ─── Email templates ───

const SIG_TEXT = "The Truss Team";
const DASHBOARD_URL = PUBLIC_URL;
const SITE_URL = process.env.TRUSS_SITE_URL || "https://github.com/binarysquadd/truss";
const DOCS_URL = process.env.TRUSS_DOCS_URL || SITE_URL;

// Truss logo SVG (inline, ~200 bytes)
const LOGO_SVG = `<svg viewBox="0 0 32 26" width="24" height="20" fill="none" xmlns="http://www.w3.org/2000/svg">
  <line x1="2" y1="4" x2="30" y2="4" stroke="#9f1239" stroke-width="2.2" stroke-linecap="round"/>
  <line x1="2" y1="22" x2="30" y2="22" stroke="#9f1239" stroke-width="2.2" stroke-linecap="round"/>
  <line x1="2" y1="4" x2="2" y2="22" stroke="#9f1239" stroke-width="2.2" stroke-linecap="round"/>
  <line x1="16" y1="4" x2="16" y2="22" stroke="#9f1239" stroke-width="2.2" stroke-linecap="round"/>
  <line x1="30" y1="4" x2="30" y2="22" stroke="#9f1239" stroke-width="2.2" stroke-linecap="round"/>
  <circle cx="2" cy="4" r="2.5" fill="#9f1239"/><circle cx="16" cy="4" r="2.5" fill="#9f1239"/>
  <circle cx="30" cy="4" r="2.5" fill="#9f1239"/><circle cx="2" cy="22" r="2.5" fill="#9f1239"/>
  <circle cx="16" cy="22" r="2.5" fill="#9f1239"/><circle cx="30" cy="22" r="2.5" fill="#9f1239"/>
</svg>`;

export const escapeHtml = (v) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// Template tag that escapes every value, except markup built by this same tag.
export function html(strings, ...values) {
  const out = strings.reduce((acc, part, i) => {
    const v = values[i - 1];
    return acc + (v?.isMarkup ? v : escapeHtml(v)) + part;
  });
  return Object.assign(new String(out), { isMarkup: true });
}

function htmlBtn(text, href) {
  return html`<a href="${href}" style="display: inline-block; padding: 12px 28px; background: #9f1239; color: #ffffff; text-decoration: none; border-radius: 8px; font-weight: 600; font-size: 14px; margin: 8px 0;">${text}</a>`;
}

export function htmlWrap(inner, { reply = true } = {}) {
  return `
<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin: 0; padding: 0; background: #f8fafc;">
<div style="max-width: 560px; margin: 0 auto; padding: 40px 20px;">
  <!-- Logo (text-based — Gmail strips inline SVGs) -->
  <div style="text-align: center; margin-bottom: 32px;">
    <span style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 22px; font-weight: 800; color: #0f172a; letter-spacing: -0.5px;">truss<span style="color: #9f1239;">.</span></span>
  </div>
  <!-- Card -->
  <div style="background: #ffffff; border-radius: 12px; padding: 32px; border: 1px solid #e2e8f0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #1e293b; font-size: 15px; line-height: 1.65;">
    ${inner}
${reply ? `<p style="color: #94a3b8; font-size: 13px; margin-top: 20px;">You can reply to this email \u2014 I read every one.</p>` : ""}
  </div>
  <!-- Signature -->
  <div style="text-align: center; margin-top: 24px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 13px; color: #64748b;">
    ${SIG_TEXT}
  </div>
  <div style="text-align: center; margin-top: 8px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 11px; color: #94a3b8;">
    <a href="${SITE_URL}" style="color: #94a3b8; text-decoration: none;">Truss</a>
  </div>
</div>
</body></html>`;
}

export async function sendBillingAlert({ to, tenantEmail, planName, metric, currentValue, limitValue, pct }) {
  const name = tenantEmail || "there";
  const subject = `Heads up \u2014 your ${metric} is at ${pct}%`;
  const text = [
    `Hey ${name},`,
    "",
    `Just a heads up \u2014 your ${metric} usage hit ${pct}% of your ${planName} limit.`,
    "",
    `Current: ${currentValue}`,
    `Limit: ${limitValue}`,
    "",
    "Not urgent yet, but worth keeping an eye on. You can add a booster ($5/mo) or upgrade your plan if you need more room.",
    "",
    `You can reply to this email \u2014 I read every one.`,
    "",
    SIG_TEXT,
  ].join("\n");

  const markup = htmlWrap(html`
    <p>Hey ${name},</p>
    <p>Just a heads up \u2014 your <strong>${metric}</strong> usage hit <strong>${pct}%</strong> of your <strong>${planName}</strong> limit.</p>
    <p>Current: <strong>${currentValue}</strong><br>Limit: <strong>${limitValue}</strong></p>
    <p>Not urgent yet, but worth keeping an eye on. You can add a booster ($5/mo) or upgrade your plan if you need more room.</p>
  `);

  return sendEmail({ to, subject, text, html: markup });
}

// ─── Trial lifecycle ───

export async function sendTrialWelcome({ to, displayName, daysLeft = 14, dashboardUrl = "" }) {
  const name = displayName || "there";
  const dUrl = dashboardUrl || DASHBOARD_URL;
  const docsUrl = DOCS_URL;
  const subject = "Your Truss trial is live";
  const text = [
    `Hey ${name},`,
    "",
    "Your 14-day trial is live. Full access, every feature, no credit card.",
    "",
    "Your dashboard is ready \u2014 database, auth, storage, permissions, realtime, feature flags, and everything else. All connected, all yours.",
    "",
    `Open your dashboard: ${dUrl}`,
    "",
    `New to the platform? The quickstart guide walks you through everything: ${docsUrl}/getting-started/quickstart`,
    "",
    `You've got ${daysLeft} days. If you need a hand or have feedback, just reply to this email.`,
    "",
    SIG_TEXT,
  ].join("\n");

  const markup = htmlWrap(html`
    <p>Hey ${name},</p>
    <p>Your 14-day trial is live. Full access, every feature, no credit card.</p>
    <p>Your dashboard is ready \u2014 database, auth, storage, permissions, realtime, feature flags, and everything else. All connected, all yours.</p>
    <div style="text-align: center; margin: 28px 0 16px;">
      ${htmlBtn("Open Your Dashboard", dUrl)}
    </div>
    <p style="text-align: center; margin-bottom: 24px;">
      <a href="${docsUrl}/getting-started/quickstart" style="color: #64748b; font-size: 13px; text-decoration: underline; text-underline-offset: 2px;">Read the quickstart guide</a>
    </p>
    <p style="color: #64748b; font-size: 13px; text-align: center;">${daysLeft} days remaining on your trial</p>
  `);

  return sendEmail({ to, subject, text, html: markup });
}

export async function sendTrialMidpoint({ to, displayName, daysLeft = 7 }) {
  const name = displayName || "there";
  const subject = "One week in \u2014 how's it going?";
  const text = [
    `Hey ${name},`,
    "",
    "You're a week into your trial. Quick question: have you connected your app yet?",
    "",
    "If not, here's what most people do first:",
    "  - Grab your API key from Settings",
    "  - Use the REST API to read/write your database",
    "  - Set up auth so your users can log in",
    "",
    "If something's confusing or broken, tell me. I'd rather fix it now than lose you.",
    "",
    `You can reply to this email \u2014 I read every one.`,
    "",
    SIG_TEXT,
  ].join("\n");

  const markup = htmlWrap(html`
    <p>Hey ${name},</p>
    <p>You're a week into your trial. Quick question: have you connected your app yet?</p>
    <p>If not, here's what most people do first:</p>
    <ul style="line-height: 1.8; padding-left: 20px;">
      <li>Grab your API key from Settings</li>
      <li>Use the REST API to read/write your database</li>
      <li>Set up auth so your users can log in</li>
    </ul>
    <p>If something's confusing or broken, tell me. I'd rather fix it now than lose you.</p>
  `);

  return sendEmail({ to, subject, text, html: markup });
}

export async function sendTrialUrgent({ to, displayName, daysLeft = 2 }) {
  const name = displayName || "there";
  const subject = `${daysLeft} day${daysLeft !== 1 ? "s" : ""} left on your trial`;
  const text = [
    `Hey ${name},`,
    "",
    `Quick note \u2014 your trial wraps up in ${daysLeft} day${daysLeft !== 1 ? "s" : ""}.`,
    "",
    "After that, your data stays safe (I don't delete anything), but writes get paused until you pick a plan.",
    "",
    "Plans start at $9/month. If the price doesn't work for your situation, reply and tell me \u2014 I'm flexible for early users.",
    "",
    `You can reply to this email \u2014 I read every one.`,
    "",
    SIG_TEXT,
  ].join("\n");

  const markup = htmlWrap(html`
    <p>Hey ${name},</p>
    <p>Quick note \u2014 your trial wraps up in <strong>${daysLeft} day${daysLeft !== 1 ? "s" : ""}</strong>.</p>
    <p>After that, your data stays safe (I don't delete anything), but writes get paused until you pick a plan.</p>
    <p>Plans start at $9/month. If the price doesn't work for your situation, reply and tell me \u2014 I'm flexible for early users.</p>
  `);

  return sendEmail({ to, subject, text, html: markup });
}

export async function sendTrialExpired({ to, displayName, billingUrl = "" }) {
  const name = displayName || "there";
  const subject = "Your trial ended \u2014 your data is still here";
  const text = [
    `Hey ${name},`,
    "",
    "Your 14-day trial wrapped up. Nothing's been deleted \u2014 your database, files, and settings are all still there.",
    "",
    "You just can't write new data until you upgrade.",
    "",
    `Plans start at $9/month${billingUrl ? `: ${billingUrl}` : ""}.`,
    "",
    "If you decided Truss isn't for you, no worries. Your data stays for 90 days in case you change your mind.",
    "",
    "If there's something I could've done better, I'd genuinely love to hear it.",
    "",
    `You can reply to this email \u2014 I read every one.`,
    "",
    SIG_TEXT,
  ].join("\n");

  const markup = htmlWrap(html`
    <p>Hey ${name},</p>
    <p>Your 14-day trial wrapped up. Nothing's been deleted \u2014 your database, files, and settings are all still there.</p>
    <p>You just can't write new data until you upgrade.</p>
    <p>Plans start at $9/month${billingUrl ? html`: <a href="${billingUrl}" style="color: #9f1239;">pick a plan</a>` : ""}.</p>
    <p>If you decided Truss isn't for you, no worries. Your data stays for 90 days in case you change your mind.</p>
    <p>If there's something I could've done better, I'd genuinely love to hear it.</p>
  `);

  return sendEmail({ to, subject, text, html: markup });
}

// ─── Security notifications ───

// ─── Notices about an account ───

/** A plain notice. Never throws. */
export const sendNotice = (to, subject, lines) =>
  sendEmail({ to, subject, text: lines.join("\n\n"), html: htmlWrap(lines.map((line) => String(html`<p>${line}</p>`)).join(""), { reply: false }) });

export async function sendPaymentFailed({ to, displayName, graceDays = 7 }) {
  const name = displayName || "there";
  const subject = "Payment failed \u2014 heads up";
  const text = [
    `Hey ${name},`,
    "",
    "Your latest payment didn't go through.",
    "",
    `You've got ${graceDays} days to update your card before writes get paused.`,
    "",
    "Go to Settings > Billing in the dashboard to fix it.",
    "",
    "If there's an issue with the charge, just reply here.",
    "",
    `You can reply to this email \u2014 I read every one.`,
    "",
    SIG_TEXT,
  ].join("\n");

  const markup = htmlWrap(html`
    <p>Hey ${name},</p>
    <p>Your latest payment didn't go through.</p>
    <p>You've got <strong>${graceDays} days</strong> to update your card before writes get paused.</p>
    <p>Go to <a href="#" style="color: #9f1239;">Settings > Billing</a> in the dashboard to fix it.</p>
    <p>If there's an issue with the charge, just reply here.</p>
  `);

  return sendEmail({ to, subject, text, html: markup });
}

export async function sendGraceExpiring({ to, displayName, daysLeft = 2 }) {
  const name = displayName || "there";
  const subject = `${daysLeft} day${daysLeft !== 1 ? "s" : ""} to update your payment`;
  const text = [
    `Hey ${name},`,
    "",
    `Just a reminder \u2014 your grace period runs out in ${daysLeft} day${daysLeft !== 1 ? "s" : ""}.`,
    "",
    "After that, your plan downgrades and writes get paused.",
    "",
    "Update your card in Settings > Billing to keep things running.",
    "",
    `You can reply to this email \u2014 I read every one.`,
    "",
    SIG_TEXT,
  ].join("\n");

  const markup = htmlWrap(html`
    <p>Hey ${name},</p>
    <p>Just a reminder \u2014 your grace period runs out in <strong>${daysLeft} day${daysLeft !== 1 ? "s" : ""}</strong>.</p>
    <p>After that, your plan downgrades and writes get paused.</p>
    <p>Update your card in <a href="#" style="color: #9f1239;">Settings > Billing</a> to keep things running.</p>
  `);

  return sendEmail({ to, subject, text, html: markup });
}

export async function sendPlanChanged(to, name, newPlan) {
  const subject = `Your Truss plan has been updated to ${newPlan}`;
  const text = [
    `Hey ${name || "there"},`,
    "",
    `Your Truss plan has been changed to ${newPlan}. Your new limits are now active.`,
    "",
    `You can review your plan details in the billing dashboard: ${DASHBOARD_URL}`,
    "",
    `You can reply to this email — I read every one.`,
    "",
    SIG_TEXT,
  ].join("\n");

  const markup = htmlWrap(html`
    <p>Hey ${name || "there"},</p>
    <p>Your Truss plan has been changed to <strong>${newPlan}</strong>. Your new limits are now active.</p>
    <p>You can review your plan details in the <a href="${DASHBOARD_URL}" style="color: #9f1239;">billing dashboard</a>.</p>
  `);

  return sendEmail({ to, subject, text, html: markup });
}

export async function sendPaymentConfirmation(to, name, amountCents) {
  const amount = (amountCents / 100).toFixed(2);
  const subject = `Payment received — $${amount}`;
  const text = [
    `Hey ${name || "there"},`,
    "",
    `We received your payment of $${amount}. Thank you for using Truss!`,
    "",
    `View your invoices in the billing dashboard: ${DASHBOARD_URL}`,
    "",
    `You can reply to this email — I read every one.`,
    "",
    SIG_TEXT,
  ].join("\n");

  const markup = htmlWrap(html`
    <p>Hey ${name || "there"},</p>
    <p>We received your payment of <strong>$${amount}</strong>. Thank you for using Truss!</p>
    <p>View your invoices in the <a href="${DASHBOARD_URL}" style="color: #9f1239;">billing dashboard</a>.</p>
  `);

  return sendEmail({ to, subject, text, html: markup });
}
