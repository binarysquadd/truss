# Running Truss with Docker Compose

To install, follow the [install guide](../docs/INSTALL.md#docker-compose). This page is for
afterwards. Run the commands in the folder that holds `docker-compose.selfhosted.yml` and
`.env.selfhosted`.

## Everyday commands

`install.sh` puts a small `truss` command in the folder:

```bash
./truss status                          # what is running, and the address
./truss logs truss-api                  # follow the logs of one service
./truss domain app.example.com          # your domain, with automatic HTTPS
./truss gateway api.example.com         # the API gateway, on a second name
./truss set SMTP_HOST=smtp.example.com  # change settings and apply them
./truss stop                            # stop everything; your data is kept
./truss help                            # all commands
```

Installed by hand? Download the command next to your Compose file:

<!-- x-release-please-start-version -->
```bash
curl -fsSL https://raw.githubusercontent.com/binarysquadd/truss/v0.5.0/selfhosted/truss -o truss && chmod +x truss
```
<!-- x-release-please-end -->

For anything else, `./truss compose ...` runs Docker Compose with the right files.

## Update

```bash
./truss update
```

It saves a backup, moves to the newest release and waits until it answers. Your env file stays as it is.
An install from before this command existed gets it when you run `install.sh` again from the folder above.

**From 0.5.0 or older:** signing out did not end the session on the server. End all of them once after
updating, and everybody signs in again:

```bash
./truss compose exec postgres psql -U truss -c 'UPDATE sessions SET active = false'
```

To go back, run `./truss update 0.5.0` with the release you want. Your data still works. 0.5.0 and older
have no `truss` command, so keep the file.

## Back up and restore

```bash
./truss backup
./truss restore backups/truss-20270102-120000.tar.gz
```

A backup is one file with every database, the stored files and your secrets, so keep it private and copy it
to another machine. `restore` replaces everything in the install. It also works on a new server: install
there first, then restore. Scheduled backups of single databases are in the console under **Database**.

## Optional parts

- **MCP server for AI agents:** on in new installs through `COMPOSE_PROFILES=mcp` in `.env.selfhosted`.
  In an older install, add that line and run `./truss start`. Agents connect at `/mcp` on your public URL
  and you approve them in the browser. `TRUSS_MCP_OAUTH=false` accepts only API keys.
- **Monitoring:** see the
  [observability guide](https://docs.truss.binarysquad.org/guides/observability/).

## Behind your own proxy

`./truss domain` is the easy way. If another web server already uses ports 80 and 443, set the address and
send traffic to port 3000. The second setting makes request limits count each visitor, not your proxy.

```bash
./truss set TRUSS_PUBLIC_URL=https://app.example.com TRUST_PROXY_HOPS=2
```

## Connect a database tool

Postgres is not reachable from outside by default. To open it to this machine only, create
`docker-compose.override.yml` and add `-f docker-compose.override.yml` to the command:

```yaml
services:
  postgres:
    ports: ["127.0.0.1:5432:5432"]
```
