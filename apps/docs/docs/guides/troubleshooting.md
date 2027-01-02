---
title: Troubleshooting
description: "Fixes for common Truss problems: the first admin password, ports in use, ARM machines, sign-in, CORS, email and services that do not start."
---

This page covers the most common issues you may encounter when self-hosting Truss and how to resolve them.

## I cannot find the admin password

It is in the env file when you installed with `install.sh`, and in a file in the API container when you
did not choose one. The commands for each way to install are under
[First login](../getting-started/self-hosting.md#first-login).

---

## A port is already in use

**Symptoms:** Docker says `port is already allocated` or `address already in use`.

Choose other ports in `.env.selfhosted`, and put the new dashboard port in the public URL too:

```bash
TRUSS_PORT=3100
TRUSS_OAUTH_PORT=4544
TRUSS_MCP_PORT=8865
TRUSS_PUBLIC_URL=http://localhost:3100
```

Then run `docker compose -f docker-compose.selfhosted.yml --env-file .env.selfhosted up -d`.

---

## The images do not run on ARM

**Symptoms:** `no matching manifest for linux/arm64`, or `exec format error`.

The published images are for Intel and AMD only. On Apple Silicon, AWS Graviton or Raspberry Pi, build
them from source: clone the repository and uncomment the `build:` blocks in the Compose file.

---

## CSRF token mismatch

**Symptoms:** `403 Forbidden` or "CSRF token mismatch" errors on login, registration, or settings forms.

**Causes:**

- **Cross-domain cookies:** If your dashboard and API are on different subdomains (e.g. `app.example.com` and `api.example.com`), the CSRF cookie must be set with `Domain=.example.com` so both origins can read it.
- **Stale tokens after login:** After a successful login, the session cookie replaces the anonymous CSRF token. If a stale CSRF token remains in a duplicate cookie, the server rejects it.
- **SameSite mismatch:** CSRF cookies should use `SameSite=Lax`. If your reverse proxy strips or rewrites cookie attributes, the browser may not send the cookie.

**Solutions:**

1. Clear all cookies for your Truss address and sign in again.
2. Calling `/api` from a script? Send the `X-CSRF-Token` header. See
    [Call the dashboard API from a script](../api-reference/rest-api.md#call-the-dashboard-api-from-a-script).
3. Verify your reverse proxy (Nginx, Caddy, Traefik) is not stripping `Set-Cookie` headers.

---

## SMTP port 465 blocked

**Symptoms:** Email sending fails with connection timeout or `ECONNREFUSED` on port 465.

**Cause:** Many hosting providers (Hetzner, AWS Lightsail, GCP) block outbound port 465 (implicit TLS) to prevent spam.

**Solution:**

Use port **587** (explicit TLS / STARTTLS) instead. Update your environment variables:

```bash
SMTP_PORT=587
SMTP_HOST=smtp.your-provider.com
```

Port 587 with STARTTLS is the recommended standard for authenticated mail submission and is not blocked by most providers.

---

## Session not established after login

**Symptoms:** Login succeeds (Kratos returns a session), but the dashboard shows "Not authenticated" or redirects back to login.

**Causes:**

- **CORS misconfiguration:** The browser blocks the `Set-Cookie` header if the API origin is not in `CORS_ALLOWED_ORIGINS`.
- **Missing credentials mode:** Fetch requests must include `credentials: 'include'` for cross-origin cookie handling.
- **Cookie domain mismatch:** The session cookie domain must match the dashboard domain.

**Solutions:**

1. Verify `CORS_ALLOWED_ORIGINS` includes your dashboard URL (e.g. `https://app.example.com`).
2. Check that the session cookie has `Domain=.example.com`, `SameSite=None`, `Secure=true`, and `HttpOnly=true`.
3. Confirm your dashboard is served over HTTPS: browsers reject `SameSite=None` cookies on HTTP.
4. In DevTools > Network, inspect the login response headers. Look for `Set-Cookie` and verify the browser accepts it (check the "Cookies" tab on the request).

---

## 502/503 from Ory services

**Symptoms:** API returns `502 Bad Gateway` or `503 Service Unavailable` for authentication, authorization, or OAuth2 endpoints.

**Cause:** One or more Ory services (Kratos, Keto, Hydra) are not running or not reachable from the API server.

**Diagnostic steps:**

These steps are for Docker Compose. Run them in the folder that holds your Compose file.

1. See which service is not running:

    ```bash
    docker compose -f docker-compose.selfhosted.yml --env-file .env.selfhosted ps
    ```

2. Read its log:

    ```bash
    docker compose -f docker-compose.selfhosted.yml --env-file .env.selfhosted logs --tail 50 kratos keto hydra
    ```

3. Start it again:

    ```bash
    docker compose -f docker-compose.selfhosted.yml --env-file .env.selfhosted up -d
    ```

The migrations of Kratos, Keto and Hydra run in their own one-time containers, such as
`kratos-migrate`. If a service does not start after an upgrade, read the log of that container.

If you run the Ory services yourself, check that `KRATOS_PUBLIC_URL`, `KRATOS_ADMIN_URL`,
`KETO_READ_URL`, `KETO_WRITE_URL` and `HYDRA_ADMIN_URL` point to them. See
[Configuration](../getting-started/configuration.md#authentication-ory-kratos).
