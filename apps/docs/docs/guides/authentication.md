---
title: Authentication
description: "Sign-in with Truss and Ory Kratos: email and password, recovery, passkeys and authenticator codes, and which methods each install turns on."
---

Truss provides a self-service authentication system powered by Ory Kratos. It covers login, registration, account recovery, the settings flow, and multi-factor authentication (TOTP, WebAuthn security keys, recovery codes), plus passwordless sign-in with passkeys. Everything is available via API and client SDKs.

Administrators manage everyone's accounts in the console under **Authentication**: see [Identity Management](#identity-management).

## Setup

Set these environment variables in `apps/api/.env`:

```ini
KRATOS_PUBLIC_URL=http://localhost:4433
KRATOS_ADMIN_URL=http://localhost:4434
KRATOS_ADMIN_TOKEN=your-admin-token
TRUSS_AUTH_REQUIRED=true
```

With `TRUSS_AUTH_REQUIRED=true`, the dashboard requires login. Set to `false` for local development without auth.

Optional configuration:

```ini
# Identity schema ID (defaults to "default")
KRATOS_IDENTITY_SCHEMA_ID=default
```

---

## Login Methods

What each install turns on:

| Method | Docker Compose | Helm chart |
|---|---|---|
| Email and password, recovery by emailed code | On | On |
| Authenticator app (TOTP), recovery codes | On | Off |
| Passkeys | On, for `localhost` or the domain you set with `./truss domain` | Off |
| Security keys (WebAuthn) | Off | Off |
| Social sign-in | Off | Off |

To use a method that is off, change the Kratos configuration yourself. Emailed codes need SMTP
settings. SAML is not available: it needs an Ory Enterprise License.

### Email + Password

The standard credential-based login flow. Truss uses Kratos API flows (not browser flows) to avoid CSRF issues when the frontend and backend are on different origins.

**Dashboard:** the sign-in page

**Flow:**

1. Frontend calls `GET /api/auth/login` to initialize a Kratos login flow
2. User submits credentials via `POST /api/auth/login`
3. Server stores the session token in an HttpOnly cookie (`truss_session`)
4. Subsequent requests are authenticated via the cookie

```bash
# 1. Initialize login flow
curl http://localhost:3000/api/auth/login

# 2. Submit credentials
curl -X POST http://localhost:3000/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{
    "flowId": "<id from step 1>",
    "method": "password",
    "identifier": "user@example.com",
    "password": "securepassword123"
  }'
```

### TOTP MFA (Authenticator App)

Time-based one-time password MFA using apps like Google Authenticator or Authy. Users can set up, verify, and remove TOTP from the settings page.

**Dashboard:** Authentication > Security

**API Endpoints:**

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/auth/mfa/status` | Get current MFA status (TOTP enabled, WebAuthn devices, recovery codes) |
| `POST` | `/api/auth/mfa/totp/setup` | Start TOTP setup: returns QR code URI and secret |
| `POST` | `/api/auth/mfa/totp/verify` | Verify TOTP code to complete setup |
| `DELETE` | `/api/auth/mfa/totp` | Remove TOTP from the account |

Working samples for each step are in the [MFA guide](mfa.md).

### WebAuthn MFA (Security Keys)

Hardware security key support (YubiKey, etc.) via the FIDO2/WebAuthn protocol. Setup, verification, and removal are handled through the settings flow.

**Dashboard:** Authentication > Security

**API Endpoints:**

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/auth/mfa/webauthn/setup` | Start WebAuthn registration: returns credential creation options |
| `POST` | `/api/auth/mfa/webauthn/verify` | Complete WebAuthn registration with attestation response |
| `DELETE` | `/api/auth/mfa/webauthn` | Remove WebAuthn credential |

Working samples for each step are in the [MFA guide](mfa.md).

### Recovery Codes

Backup codes for account recovery when MFA devices are unavailable. Generate a set of one-time codes, confirm them, or revoke them.

**Dashboard:** Authentication > Security

**API Endpoints:**

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/auth/mfa/recovery-codes/generate` | Generate a new set of recovery codes |
| `POST` | `/api/auth/mfa/recovery-codes/confirm` | Confirm codes have been saved (activates them) |
| `DELETE` | `/api/auth/mfa/recovery-codes` | Revoke all recovery codes |

```bash
# Generate recovery codes
curl -X POST http://localhost:3000/api/auth/mfa/recovery-codes/generate \
  -H "Cookie: truss_session=your-session-token"
# Returns: { "codes": ["abc123", "def456", ...] }

# Confirm codes saved
curl -X POST http://localhost:3000/api/auth/mfa/recovery-codes/confirm \
  -H "Cookie: truss_session=your-session-token"

# Revoke all codes
curl -X DELETE http://localhost:3000/api/auth/mfa/recovery-codes \
  -H "Cookie: truss_session=your-session-token"
```

### Passkeys

Passwordless FIDO2/WebAuthn assertion flow. Users can sign in with biometrics or a security key without entering a password.

**API Endpoints:**

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/auth/login/passkey` | Initialize a passkey login flow: returns assertion options |
| `POST` | `/api/auth/login/passkey` | Complete passkey login with assertion response |

=== "JavaScript"

    ```javascript
    // Initialize passkey login
    const options = await fetch(`${TRUSS_URL}/api/auth/login/passkey`).then(r => r.json());

    // Browser handles the key interaction
    const assertion = await navigator.credentials.get({
      publicKey: options.publicKey,
    });

    // Complete login
    const session = await fetch(`${TRUSS_URL}/api/auth/login/passkey`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ flow_id: "<flow id>", passkey_login: JSON.stringify(assertion) }),
    }).then(r => r.json());
    ```

=== "cURL"

    ```bash
    # Initialize passkey login flow
    curl http://localhost:3000/api/auth/login/passkey

    # Complete passkey login (assertion response from browser)
    curl -X POST http://localhost:3000/api/auth/login/passkey \
      -H "Content-Type: application/json" \
      -d '{"flow_id": "<flow id>", "passkey_login": "<assertion-json>"}'
    ```

### Email OTP

Signing in with an emailed code or link is not finished yet. Emailed codes work for account recovery.

### Social / OIDC Login

Off by default. Ory Kratos supports these providers, and you add their settings to the Kratos
configuration yourself.

**Supported providers:** Google, GitHub, Apple, Microsoft, Discord, GitLab, Facebook, Twitter/X, LinkedIn, Slack, Spotify, Twitch, Bitbucket, Dropbox, Yandex, VK, Dingtalk, and any custom OIDC provider.

**Configuration:**

Providers are set in the Ory Kratos configuration. **Authentication > Providers** shows which ones Kratos offers now, the callback address to register with each provider, and the settings to copy:

```yaml
# kratos.yml
selfservice:
  methods:
    oidc:
      enabled: true
      config:
        providers:
          - id: github
            provider: github
            client_id: YOUR_CLIENT_ID
            client_secret: YOUR_CLIENT_SECRET
            mapper_url: base64://YOUR_JSONNET_MAPPER
            scope: [user:email]
```

The provider sends people back to Kratos, so its public address (`serve.public.base_url`) must be reachable from browsers. The bundled Compose file keeps Kratos inside the Docker network, so publish it yourself first. The sign-in page of the Truss console does not show social logins; they are for your own apps.

Once configured in Kratos, OIDC providers surface as login options in the standard Kratos login flow returned by `GET /api/auth/login`.

---

## Identity Management

Accounts are shared by the whole server, so these screens and routes are for **server administrators** only: the first-boot admin, the identities in `TRUSS_ADMIN_IDENTITY_IDS`, and anyone an administrator promotes. Owning an organization is not enough, and API keys and AI agents can never use them. Every change is written to the audit log.

| Screen | What you can do |
|--------|-----------------|
| **Authentication > Overview** | Sign-ins and failures, number of accounts, what Kratos allows |
| **Authentication > Users** | List, search, create, import and export (CSV); ban, deactivate, delete; edit metadata; reset a password; end sessions; send verification and recovery emails; make a recovery link; make someone an administrator |
| **Authentication > Providers** | See social logins and how to add one |
| **Authentication > Sessions** | See, extend and end sessions; login history |
| **Authentication > Developer** | Webhooks for sign-in events, email templates, identity schemas |

| Method | Path | Description |
|--------|------|-------------|
| `GET`, `POST` | `/api/auth/identities` | List (with `search`, `page_size`, `page_token`) or create |
| `GET`, `DELETE` | `/api/auth/identities/:id` | One account with its sessions, or delete it |
| `PATCH` | `/api/auth/identities/:id/state` | `active` or `inactive` |
| `POST` | `/api/auth/identities/:id/ban`, `/unban` | Block or allow sign-in |
| `PUT` | `/api/auth/identities/:id/metadata` | Public and admin metadata |
| `PUT` | `/api/auth/identities/:id/administrator` | Give or take administrator rights |
| `POST` | `/api/auth/identities/:id/reset-password` | Set a new password and end the sessions |
| `POST` | `/api/auth/identities/:id/create-recovery-link` | A link and code to pass on yourself |
| `POST` | `/api/auth/identities/:id/send-recovery`, `/send-verification` | Email a code |
| `POST` | `/api/auth/identities/batch-action` | `activate`, `deactivate` or `delete` for up to 100 accounts |
| `POST`, `GET` | `/api/auth/users/import`, `/api/auth/users/export` | Import a list, or export CSV or JSON without passwords |
| `GET` | `/api/auth/sessions`, `/api/auth/login-history`, `/api/auth/stats` | Sessions, sign-ins and totals |

The last administrator cannot be removed, banned or demoted, and administrators cannot do that to themselves. Someone who owns an organization that others use must hand it over before their account can be deleted. Truss has no "sign in as this user", because Kratos offers no safe way to do it.

Your own backend can read identities with a service-role API key through `GET /v1/auth/identities` (see [Client API](#client-api) below).

---

## Security

### Breached Password Detection (HIBP)

Truss integrates with the Have I Been Pwned (HIBP) API to check passwords against known data breaches. When enabled, users cannot set passwords that appear in breach databases.

This is configured in Kratos:

```yaml
# kratos.yml
selfservice:
  methods:
    password:
      config:
        haveibeenpwned_enabled: true
```

### Password Policy

Configure minimum password length, similarity checks, and other rules. Password policy is set in the Kratos configuration file.

Kratos password policy options:

```yaml
selfservice:
  methods:
    password:
      config:
        min_password_length: 8
        identifier_similarity_check_enabled: true
        haveibeenpwned_enabled: true
        max_breaches: 0  # Reject any breached password
```

### MFA Enforcement

Require the highest available authentication level. When enabled, users with MFA configured must always provide their second factor.

Configured in the Kratos identity schema via `aal` (Authenticator Assurance Level):

- `aal1`: Password only
- `aal2`: Password + second factor required

### Account Enumeration Protection

Kratos natively protects against user enumeration attacks. Login and registration flows return identical responses whether an account exists or not, preventing attackers from discovering valid email addresses.

This is enabled by default in Kratos and requires no additional configuration.

### Brute Force Protection

Flow TTL limits throttle automated login attempts. Each Kratos flow has a configurable time-to-live, and expired flows must be re-initialized.

```yaml
# kratos.yml
selfservice:
  flows:
    login:
      lifespan: 10m  # Flow expires after 10 minutes
    registration:
      lifespan: 10m
```

---

## Account Recovery

Users recover their own accounts through the self-service recovery flow (powered by the Kratos `code` strategy). Recovery is a two-step flow: initialize it, then submit the email along with the returned `flowId`.

**API Endpoints:**

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/auth/recovery` | Initialize a recovery flow |
| `POST` | `/api/auth/recovery` | Submit the recovery request (email → code → new password) |

```bash
# 1. Initialize a recovery flow (returns a flow with an "id")
curl http://localhost:3000/api/auth/recovery

# 2. Submit the recovery request
curl -X POST http://localhost:3000/api/auth/recovery \
  -H "Content-Type: application/json" \
  -d '{"flowId": "<flow-id>", "email": "user@example.com", "method": "code"}'
```

An administrator can also make a link and code under **Authentication > Users > Recovery Link**, for a server without email.

### Email

Set a mail server with the [`SMTP_*` variables](/getting-started/configuration/#email) or under **Settings > General**. The bundled Compose file and Helm chart let Kratos send its emails through Truss, so verification and recovery emails use the wording you set under **Authentication > Developer > Email Templates**. If you run Kratos yourself, it keeps sending its own emails until you point its courier at Truss.

---

## Hooks & Events

### Session Hook

Auto-login after registration. When configured, users are automatically signed in after completing the registration flow (no separate login step).

This is a Kratos after-registration hook:

```yaml
# kratos.yml
selfservice:
  flows:
    registration:
      after:
        password:
          hooks:
            - hook: session
```

---

## Developer Experience

### Prebuilt UI Components

Copy-paste authentication components for common frameworks. Available in the dashboard under Authentication > Developer.

=== "React"

    ```jsx
    import { useState } from "react";

    function LoginForm({ onSuccess }) {
      const [email, setEmail] = useState("");
      const [password, setPassword] = useState("");
      const [error, setError] = useState(null);

      const handleSubmit = async (e) => {
        e.preventDefault();
        const res = await fetch("/api/auth/login", { method: "GET" });
        const { id: flowId } = await res.json();
        const login = await fetch("/api/auth/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ flowId, method: "password", identifier: email, password }),
        });
        if (login.ok) onSuccess(await login.json());
        else setError("Invalid credentials");
      };

      return (
        <form onSubmit={handleSubmit}>
          <input type="email" value={email} onChange={e => setEmail(e.target.value)} placeholder="Email" />
          <input type="password" value={password} onChange={e => setPassword(e.target.value)} placeholder="Password" />
          {error && <p style={{ color: "red" }}>{error}</p>}
          <button type="submit">Sign in</button>
        </form>
      );
    }
    ```

=== "Flask (Python)"

    ```python
    from flask import Flask, request, redirect, session
    import requests

    app = Flask(__name__)
    TRUSS_URL = "http://localhost:3000"

    @app.route("/login", methods=["GET", "POST"])
    def login():
        if request.method == "POST":
            email = request.form["email"]
            password = request.form["password"]

            # Initialize flow
            flow = requests.get(f"{TRUSS_URL}/api/auth/login").json()

            # Submit credentials
            res = requests.post(f"{TRUSS_URL}/api/auth/login", json={
                "flowId": flow["id"],
                "method": "password",
                "identifier": email,
                "password": password,
            })
            if res.ok:
                session["token"] = res.cookies["truss_session"]
                return redirect("/dashboard")
            return "Invalid credentials", 401
        return '<form method="POST"><input name="email"><input name="password" type="password"><button>Login</button></form>'
    ```

=== "Go"

    ```go
    package main

    import (
        "encoding/json"
        "fmt"
        "net/http"
        "strings"
    )

    func loginHandler(w http.ResponseWriter, r *http.Request) {
        if r.Method == "POST" {
            r.ParseForm()
            email := r.FormValue("email")
            password := r.FormValue("password")

            // Initialize flow
            resp, _ := http.Get("http://localhost:3000/api/auth/login")
            var flow struct{ ID string `json:"id"` }
            json.NewDecoder(resp.Body).Decode(&flow)

            // Submit credentials
            body := fmt.Sprintf(`{"flowId":%q,"method":"password","identifier":%q,"password":%q}`, flow.ID, email, password)
            loginResp, _ := http.Post("http://localhost:3000/api/auth/login",
                "application/json", strings.NewReader(body))

            if loginResp.StatusCode == 200 {
                for _, c := range loginResp.Cookies() {
                    if c.Name == "truss_session" {
                        http.SetCookie(w, &http.Cookie{Name: "session", Value: c.Value, Path: "/", HttpOnly: true})
                    }
                }
                http.Redirect(w, r, "/dashboard", http.StatusFound)
                return
            }
            http.Error(w, "Invalid credentials", 401)
        }
    }
    ```

### SDK Snippets

Complete SDK examples for all 6 core auth flows (sign up, sign in, get session, update settings, recovery, logout) in 4 languages.

**Dashboard:** Authentication > Developer

=== "JavaScript / TypeScript"

    ```javascript
    import { Configuration, FrontendApi } from "@ory/client";

    const kratos = new FrontendApi(new Configuration({
      basePath: "http://localhost:4433",
      baseOptions: { withCredentials: true },
    }));

    // Sign up
    const { data: flow } = await kratos.createBrowserRegistrationFlow();
    await kratos.updateRegistrationFlow({
      flow: flow.id,
      updateRegistrationFlowBody: {
        method: "password",
        password: "securePass123",
        traits: { email: "user@example.com" },
      },
    });

    // Sign in
    const { data: loginFlow } = await kratos.createBrowserLoginFlow();
    await kratos.updateLoginFlow({
      flow: loginFlow.id,
      updateLoginFlowBody: {
        method: "password",
        identifier: "user@example.com",
        password: "securePass123",
      },
    });

    // Get current session
    const { data: session } = await kratos.toSession();
    console.log(session.identity.traits.email);

    // Logout
    const { data: logoutFlow } = await kratos.createBrowserLogoutFlow();
    await kratos.updateLogoutFlow({ token: logoutFlow.logout_token });
    ```

=== "Python"

    ```python
    import ory_client

    config = ory_client.Configuration(host="http://localhost:4433")
    api = ory_client.FrontendApi(ory_client.ApiClient(config))

    # Sign up
    flow = api.create_browser_registration_flow()
    api.update_registration_flow(
        flow=flow.id,
        update_registration_flow_body={
            "method": "password",
            "password": "securePass123",
            "traits": {"email": "user@example.com"},
        },
    )

    # Sign in
    login_flow = api.create_browser_login_flow()
    api.update_login_flow(
        flow=login_flow.id,
        update_login_flow_body={
            "method": "password",
            "identifier": "user@example.com",
            "password": "securePass123",
        },
    )

    # Get current session
    session = api.to_session()
    print(session.identity.traits["email"])
    ```

=== "Go"

    ```go
    import ory "github.com/ory/client-go"

    config := ory.NewConfiguration()
    config.Servers = ory.ServerConfigurations{{URL: "http://localhost:4433"}}
    client := ory.NewAPIClient(config)

    // Sign up
    flow, _, _ := client.FrontendAPI.CreateBrowserRegistrationFlow(ctx).Execute()
    _, _, _ = client.FrontendAPI.UpdateRegistrationFlow(ctx).
      Flow(flow.Id).
      UpdateRegistrationFlowBody(ory.UpdateRegistrationFlowBody{
        UpdateRegistrationFlowWithPasswordMethod: &ory.UpdateRegistrationFlowWithPasswordMethod{
          Method:   "password",
          Password: "securePass123",
          Traits:   map[string]interface{}{"email": "user@example.com"},
        },
      }).Execute()

    // Sign in
    loginFlow, _, _ := client.FrontendAPI.CreateBrowserLoginFlow(ctx).Execute()
    _, _, _ = client.FrontendAPI.UpdateLoginFlow(ctx).
      Flow(loginFlow.Id).
      UpdateLoginFlowBody(ory.UpdateLoginFlowBody{
        UpdateLoginFlowWithPasswordMethod: &ory.UpdateLoginFlowWithPasswordMethod{
          Method:     "password",
          Identifier: "user@example.com",
          Password:   "securePass123",
        },
      }).Execute()

    // Get current session
    session, _, _ := client.FrontendAPI.ToSession(ctx).Execute()
    fmt.Println(session.Identity.Traits.(map[string]interface{})["email"])
    ```

### Audit Log

Authentication actions are logged to the audit trail. Query them by action type, search term, or date range via the client API.

**API Endpoint:**

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/v1/audit-logs` | Query audit logs (requires service_role API key) |

```bash
# Query audit logs via client API
curl "http://localhost:3000/v1/audit-logs?action=auth.login&limit=50" \
  -H "apikey: truss_sk_your_key"
```

Logged actions include: `auth.login`, `auth.register`, `auth.logout`, `auth.mfa.totp.setup`, `auth.mfa.webauthn.setup`, and more.

---

## Client API

The client API provides identity management for external tools and scripts, authenticated via API key rather than session cookie.

**Base path:** `/v1/auth/`

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/v1/auth/identities` | List identities (requires `service_role` key) |
| `GET` | `/v1/auth/identities/:id` | Get identity detail (requires `service_role` key) |

=== "JavaScript"

    ```javascript
    const API_KEY = "truss_sk_your_service_role_key";

    // List identities
    const users = await fetch("http://localhost:3000/v1/auth/identities", {
      headers: { apikey: API_KEY },
    }).then(r => r.json());

    // Get identity detail
    const user = await fetch(`http://localhost:3000/v1/auth/identities/${userId}`, {
      headers: { apikey: API_KEY },
    }).then(r => r.json());
    ```

=== "cURL"

    ```bash
    # List identities
    curl http://localhost:3000/v1/auth/identities \
      -H "apikey: truss_sk_your_key"

    # Get identity detail
    curl http://localhost:3000/v1/auth/identities/{id} \
      -H "apikey: truss_sk_your_key"
    ```

---

## Settings Flow

Users can update their own profile, password, and MFA settings through the settings flow.

**Dashboard:** Settings > Account

**API Endpoints:**

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/auth/settings` | Initialize a settings flow |
| `POST` | `/api/auth/settings` | Update settings (profile, password, MFA) |

```bash
# Initialize settings flow
curl http://localhost:3000/api/auth/settings \
  -H "Cookie: truss_session=your-session-token"

# Update password
curl -X POST http://localhost:3000/api/auth/settings \
  -H "Content-Type: application/json" \
  -H "Cookie: truss_session=your-session-token" \
  -H "X-CSRF-Token: value-of-the-truss_csrf-cookie" \
  -d '{
    "flowId": "<id from the first call>",
    "method": "password",
    "password": "newSecurePassword123"
  }'

# Update profile traits
curl -X POST http://localhost:3000/api/auth/settings \
  -H "Content-Type: application/json" \
  -H "Cookie: truss_session=your-session-token" \
  -H "X-CSRF-Token: value-of-the-truss_csrf-cookie" \
  -d '{
    "flowId": "<id from the first call>",
    "method": "profile",
    "traits": {"email": "newemail@example.com"}
  }'
```

---

## Registration

**API Endpoints:**

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/auth/register` | Initialize a registration flow |
| `POST` | `/api/auth/register` | Complete registration |

```bash
# Initialize registration
curl http://localhost:3000/api/auth/register

# Register with email + password
curl -X POST http://localhost:3000/api/auth/register \
  -H "Content-Type: application/json" \
  -d '{
    "flowId": "<id from the first call>",
    "method": "password",
    "traits": {"email": "newuser@example.com"},
    "password": "securePass123"
  }'
```

With `TRUSS_ALLOW_SIGNUP=false` both answer `403` with the code `SIGNUP_DISABLED`, except for a `POST`
with a valid `invite` token for that email address. See
[Sign-up](../getting-started/configuration.md#sign-up).
