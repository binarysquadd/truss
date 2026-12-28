import test from "node:test";
import assert from "node:assert/strict";
import { emailOff, recoveryResult } from "../../src/lib/recovery.js";

const settings = { action: "show_settings_ui", flow: { id: "s1" } };

test("an accepted code gives the session that may set a new password", () => {
  const data = { state: "passed_challenge", continue_with: [{ action: "set_ory_session_token", ory_session_token: "tok" }, settings] };
  assert.deepEqual(recoveryResult(200, data), { status: 200, token: "tok", body: { state: "passed_challenge" } });
});

test("a sent email is reported as sent", () => {
  const data = { state: "sent_email", ui: { messages: [{ type: "info", text: "An email has been sent" }] } };
  assert.deepEqual(recoveryResult(200, data), { status: 200, body: { state: "sent_email" } });
});

test("a wrong code is an error, although Kratos answers 200", () => {
  const data = { state: "sent_email", ui: { messages: [{ type: "error", text: "The recovery code is invalid" }] } };
  assert.deepEqual(recoveryResult(200, data), { status: 400, body: { error: "The recovery code is invalid" } });
});

test("a Kratos that can only redirect a browser is named as the problem", () => {
  const { status, token, body } = recoveryResult(422, { error: { id: "browser_location_change_required" }, redirect_browser_to: "http://x/settings" });
  assert.equal(status, 502);
  assert.equal(token, undefined);
  assert.match(body.error, /use_continue_with_transitions/);
});

test("errors always carry readable text", () => {
  assert.deepEqual(recoveryResult(410, { error: { message: "gone", reason: "The flow expired" } }), { status: 410, body: { error: "The flow expired" } });
  assert.equal(typeof recoveryResult(500, null).body.error, "string");
});

test("email is off only when SMTP_HOST is set and empty", () => {
  assert.equal(emailOff({ SMTP_HOST: "" }), true);
  assert.equal(emailOff({ SMTP_HOST: "smtp.example.com" }), false);
  assert.equal(emailOff({}), false);
});
