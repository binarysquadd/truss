---
title: Upgrade Truss
description: "Upgrade a Truss install safely: back up every database and file, move to the new Docker Compose file or Helm chart, and check it works."
---

Database migrations run when the new version starts, and there is no automatic way back. Take a backup
first, and read the [release notes](https://github.com/binarysquadd/truss/releases).

## Docker Compose

With the installer, this is one command. Run it in the `truss` folder:

```bash
./truss update
```

It saves a backup in `backups/`, downloads the newest release and waits until it answers. For one
certain version, add its number: `./truss update {{ truss_version }}`.

No `truss` file in the folder? Run the installer again from the folder above it. It keeps your settings
and adds the command. The rest of this section is the same work by hand.

### 1. Back up

Run this in the folder that holds your Compose file:

```bash
alias truss='docker compose --env-file .env.selfhosted -f docker-compose.selfhosted.yml'

truss exec -T postgres pg_dumpall -U truss | gzip > truss-$(date +%Y%m%d).sql.gz
docker cp "$(truss ps -q rustfs)":/data ./files-backup
cp .env.selfhosted env-backup
```

Keep the env file with the backup. Saved connection passwords cannot be read without its
`ENCRYPTION_KEY`.

### 2. Move to the new version

Each release has its own Compose file that names the matching images:

```bash
curl -fsSLO https://raw.githubusercontent.com/binarysquadd/truss/v{{ truss_version }}/docker-compose.selfhosted.yml
truss up -d
```

If you edited the Compose file, make the same edits again.

### 3. Check

```bash
truss ps
```

Every service should be running. Then sign in and open a table.

## Helm

Back up the database, then pin the new chart version:

```bash
helm upgrade truss oci://ghcr.io/binarysquadd/charts/truss --version {{ truss_version }} -n truss --reuse-values
```

## Going back

For Docker Compose, move to the older release, then load the backup from before the update:

```bash
./truss update {{ truss_version }}
./truss restore backups/truss-20270102-120000.tar.gz
```

`restore` replaces the database, files and secrets, and first saves the current state as another backup.
Queues and webhooks then wait, so that nothing is sent twice. Open **Queues** in the console to start them.

## Moving to another server

1. On the old server, run `./truss backup` and copy the file over.
2. On the new server, run the installer, then `./truss restore` with that file.
3. Point your domain at the new server.

Accounts, files and saved connections come along. The address and the ports stay those of the new server.

## Adding pgvector to an older install

Installs from 0.5.0 and older have a Postgres without [pgvector](../guides/vectors.md). Changing its image on
existing data is not safe. Instead, back up, install again in a new folder, and restore there:

```bash
./truss backup
cd .. && curl -fsSL https://raw.githubusercontent.com/binarysquadd/truss/main/install.sh |
  TRUSS_DIR=truss2 COMPOSE_PROJECT_NAME=truss2 TRUSS_PORT=3001 TRUSS_OAUTH_PORT=4445 TRUSS_MCP_PORT=8766 sh
cd truss2 && ./truss restore ../truss/backups/truss-20270102-120000.tar.gz
```

Check the new install at `http://localhost:3001`. Then stop the old one with `./truss stop`, and run
`./truss domain` with your name in the new folder.
