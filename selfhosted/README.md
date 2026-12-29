# Running Truss with Docker Compose

To install, follow the [install guide](../docs/INSTALL.md#docker-compose). This page is for
afterwards. Run the commands in the folder that holds `docker-compose.selfhosted.yml` and
`.env.selfhosted`.

To keep the commands short:

```bash
alias truss='docker compose -f docker-compose.selfhosted.yml --env-file .env.selfhosted'
```

## Everyday commands

```bash
truss ps                      # what is running
truss logs -f truss-api       # follow the logs of one service
truss restart truss-api       # restart one service
truss up -d                   # apply a change to the env file
truss down                    # stop everything; your data is kept
```

## Update

<!-- x-release-please-start-version -->
```bash
curl -fsSLO https://raw.githubusercontent.com/binarysquadd/truss/v0.5.0/docker-compose.selfhosted.yml
truss up -d
```
<!-- x-release-please-end -->

Each release's Compose file names the matching images, so the two always go together.

Database migrations run on start. Take a backup first. If you installed with `install.sh`, you can also
run it again from the folder that holds `truss`. Your env file stays as it is, so sign-up and the MCP
server are on or off as before.

**From 0.5.0 or older:** signing out did not end the session on the server. End all of them once after
updating, and everybody signs in again:

```bash
truss exec postgres psql -U truss -c 'UPDATE sessions SET active = false'
```

To go back, download the Compose file of the older release and run `truss up -d`. Your data still works.

## Back up and restore

Scheduled backups are in the console under **Database**. For a copy of every database outside Truss:

```bash
truss exec -T postgres pg_dumpall -U truss | gzip > truss-$(date +%Y%m%d).sql.gz
docker cp "$(truss ps -q rustfs)":/data ./files-backup
```

Keep `.env.selfhosted` with them: saved connection passwords cannot be read without its
`ENCRYPTION_KEY`. To restore, start only Postgres on a fresh install and load the file. Two
"already exists" messages, for `truss`, are expected.

```bash
truss up -d postgres
gunzip -c truss-20260101.sql.gz | truss exec -T postgres psql -U truss -d postgres
truss create rustfs && docker cp ./files-backup/. "$(truss ps -aq rustfs)":/data
truss run --rm --no-deps -u root --entrypoint chown rustfs -R rustfs /data
truss up -d
```

## Optional parts

- **MCP server for AI agents:** on in new installs through `COMPOSE_PROFILES=mcp` in `.env.selfhosted`.
  In an older install, add that line and run `truss up -d`. Agents connect at `/mcp` on your public URL
  and you approve them in the browser. `TRUSS_MCP_OAUTH=false` accepts only API keys.
- **Monitoring:** see the
  [observability guide](https://docs.truss.binarysquad.org/guides/observability/).

## Use your own address

Set `TRUSS_PUBLIC_URL=https://truss.example.com` and `TRUST_PROXY_HOPS=2` in `.env.selfhosted`, then
send traffic to port 3000. The second setting makes request limits count each visitor, not your proxy. With Caddy, which also gets the certificate:

```
truss.example.com {
    reverse_proxy localhost:3000
}
```

## Connect a database tool

Postgres is not reachable from outside by default. To open it to this machine only, create
`docker-compose.override.yml` and add `-f docker-compose.override.yml` to the command:

```yaml
services:
  postgres:
    ports: ["127.0.0.1:5432:5432"]
```
