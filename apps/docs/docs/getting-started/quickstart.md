---
title: Quickstart
description: "Install Truss on one server with one command and automatic HTTPS, sign in as the first admin, create an API key and make your first API call."
---

One Linux server and one command give you the whole stack: dashboard, API, Postgres, sign-in,
permissions, storage, flags and cache. You do not need to clone the repository.

## Prerequisites

- A Linux server with about 4 GB of memory and 10 GB of free disk. Intel, AMD and ARM all work.
    A Mac with Docker works too, for trying it out
- For a public address: ports 80 and 443 open in your provider's firewall, and a domain name with an A
    record that points to the server. No domain yet? Use `--domain auto`

The installer adds [Docker](https://docs.docker.com/get-docker/) on a Linux server that does not have
it. It asks first.

## 1. Install

=== "On a server, with HTTPS"

    ```bash
    curl -fsSL https://raw.githubusercontent.com/binarysquadd/truss/main/install.sh | sh -s -- --domain app.example.com
    ```

    Caddy gets the certificate and renews it. With `--domain auto` you get a free name made from the
    server's address, such as `203-0-113-5.sslip.io`. That name is run by [sslip.io](https://sslip.io),
    not by Truss, so move to your own domain before you have users: `./truss domain app.example.com`.

=== "On your own computer"

    ```bash
    curl -fsSL https://raw.githubusercontent.com/binarysquadd/truss/main/install.sh | sh
    ```

    Truss opens at `http://localhost:3000`, and only this computer can reach it.

=== "Manual (Docker Compose)"

    Download the Compose file and an env template, fill in secrets, and start:

    ```bash
    curl -fsSLO https://raw.githubusercontent.com/binarysquadd/truss/v{{ truss_version }}/docker-compose.selfhosted.yml
    curl -fsSL https://raw.githubusercontent.com/binarysquadd/truss/v{{ truss_version }}/.env.selfhosted.example -o .env.selfhosted

    # replace every GENERATE_* value. Use 16 random bytes: the Kratos secrets must be exactly 32 characters
    for name in $(grep -oE 'GENERATE_[A-Z_]+' .env.selfhosted | grep -v GENERATE_ENCRYPTION_KEY | sort -u); do
      sed -i.bak "s/=$name\$/=$(openssl rand -hex 16)/" .env.selfhosted
    done
    sed -i.bak "s/=GENERATE_ENCRYPTION_KEY\$/=$(openssl rand -hex 32)/" .env.selfhosted
    rm .env.selfhosted.bak

    docker compose -f docker-compose.selfhosted.yml --env-file .env.selfhosted up -d
    ```

The installer creates a `truss` folder, writes strong random secrets, starts everything and waits until
it answers. Running it again is safe: your settings and data are kept.

| Option | What it does |
|---|---|
| `--domain NAME` | Serves on your domain with automatic HTTPS. `auto` uses a free name |
| `--url URL` | For a local network address, or an address behind your own proxy |
| `--email EMAIL` | The email of the first admin |
| `--yes` | Asks nothing, and installs Docker if it is missing |

## 2. Log in

Open the address that the installer shows at the end, and sign in with the admin it created:

- **Email:** `admin@truss.local`, unless you used `--email`
- **Password:** shown at the end of the install, and saved in the env file:

    ```bash
    cd truss && ./truss password
    ```

    In a manual install without `TRUSS_BOOTSTRAP_ADMIN_PASSWORD`, a random one is in a file:

    ```bash
    docker compose -f docker-compose.selfhosted.yml --env-file .env.selfhosted exec truss-api cat backups/initial-admin-password
    ```

Change it immediately under **Settings → Account → Change Password**.

## 3. Look after it

Run these in the `truss` folder:

```bash
./truss status      # what is running, and the address
./truss backup      # the database, files and secrets in one file
./truss update      # back up, then move to the newest release
./truss logs        # follow the logs
./truss help        # everything else
```

## 4. Create an API key

In the dashboard, go to **Settings → API Keys → Create**. Pick `service_role` for full
server-side access. The full secret is shown once, so copy it.

!!! warning

    `service_role` keys bypass row-level checks. Keep them server-side; never ship one in a browser
    or mobile app. Use `anon` keys for client-side calls.

## 5. Make your first API call

=== "curl"

    ```bash
    curl http://localhost:3000/v1/status \
      -H "apikey: truss_sk_your_key_here"
    ```

=== "JavaScript"

    ```javascript
    const res = await fetch('http://localhost:3000/v1/status', {
      headers: { apikey: 'truss_sk_your_key_here' },
    });
    const status = await res.json();
    console.log(status.database.table_count);
    ```

The dashboard and the API share one address. On a server, use your domain in place of
`http://localhost:3000`.

## What's next?

- [Limits and known issues](limits.md): what is unfinished today
- [Self-Hosting](self-hosting.md): run it for production: Helm, TLS, hardening, backups
- [Configuration](configuration.md): every environment variable explained
- [API Keys](../guides/api-keys.md): `anon` vs `service_role`, rotation, scoping
- [Database](../guides/database.md): SQL-over-HTTP, Auto-REST, pgvector, full-text search

!!! note "Want to develop Truss itself?"

    The one-command flow above is for *running* Truss. To hack on the code (clone, `npm install`,
    hot-reload dev servers), see [CONTRIBUTING](https://github.com/binarysquadd/truss/blob/main/CONTRIBUTING.md)
    in the repo.
