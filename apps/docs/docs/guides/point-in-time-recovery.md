---
title: Point-in-Time Recovery
description: "Go back to the moment before a mistake, on a Postgres that the Truss operator runs."
---

Point-in-time recovery (PITR) gives you the database as it was at a moment you choose, for example just
before someone deleted the wrong rows. Truss does it for a Postgres that its Kubernetes operator runs.

| Your install | What to use |
|---|---|
| Truss operator, `postgres.mode: managed` | This page |
| A hosted Postgres (RDS, Cloud SQL, Neon) | Your provider's point-in-time restore |
| Docker Compose or the Helm chart | [Scheduled backups](database.md#scheduled-backups). They restore to the time of a backup, not to any moment |

## How it works

Postgres writes every change to a log (WAL) first. The operator keeps two things in an S3-compatible
bucket: a full copy of the database every night (a **base backup**), and every log file. A restore
takes the last full copy before your moment, and replays the log up to it.

## Turn it on

This needs the Truss operator, [CloudNativePG](https://cloudnative-pg.io) 1.30 or newer, and its
[Barman Cloud plugin](https://cloudnative-pg.io/plugin-barman-cloud/docs/installation/) in the same
namespace as CloudNativePG. The plugin needs cert-manager, as the Truss operator does.

Create a Secret with the keys `ACCESS_KEY_ID` and `SECRET_ACCESS_KEY`, then:

```yaml
spec:
  dependencies:
    postgres:
      mode: managed
  backup:
    enabled: true
    destinationPath: s3://my-bucket/truss
    existingSecret: backup-creds
    endpointURL: http://minio:9000   # only for a store that is not AWS S3
    retentionPolicy: 30d             # empty keeps everything
    schedule: "0 0 2 * * *"          # with seconds first. This is 02:00 every day
```

The first full copy starts right away. Two rules for the bucket:

- **Keep it away from the database.** A bucket in the same cluster is lost with the cluster. That
    includes the storage that Truss itself runs for you.
- **Save the encryption key somewhere else.** Truss encrypts saved credentials with the key in the
    Secret `<name>-app`. It is not in the backup.

## See how far back you can go

```bash
kubectl get trussinstance truss -o jsonpath='{.status.database.recovery}'
```

| Field | Meaning |
|---|---|
| `earliest` | The oldest moment you can restore |
| `lastArchived` | When the last log file was stored. Later changes exist only on the database server |
| `lastBackup` | When the last full copy finished |

A log file is stored when it is full (16 MB), or after 5 minutes if anything changed. So if you lose the
servers and their disks, you can lose up to about 5 minutes of writes. While nothing is written,
`lastArchived` stands still, and that is fine.

The `DatabaseArchived` condition is `False` when log files don't reach the bucket. Its message says why,
and the `TrussDatabaseArchivingStopped` alert fires after 10 minutes. Fix it soon: Postgres keeps the
files until they are stored, so its disk fills up.

## Restore

A restore is a **new** `TrussInstance`. The old one is only read, never changed, so you can look before
you decide.

In the dashboard, **Database > Backups > Point-in-Time Restore** makes the command for a moment you
pick. It copies your settings, without the public address. Or write it yourself:

```yaml
apiVersion: apps.truss.binarysquad.org/v1beta1
kind: TrussInstance
metadata:
  name: truss-restored
spec:
  # Same version, scaling, dependencies and backup settings as the old one.
  backup:
    enabled: true
    destinationPath: s3://my-bucket/truss
    existingSecret: backup-creds
  restore:
    from: truss
    targetTime: "2026-12-27T10:15:00Z"   # leave out for the newest state
```

Changes saved after `targetTime` are left out. The new database keeps its own folder in the bucket, so
it never writes over the old backups, and starts with its own full copy.

Then choose:

- **Copy back what you need.** Usually best after a mistake in one table: use `pg_dump --table` on the
    restored database, and load it into the old one.
- **Move over.** Check the data, then give the new instance the `host` and `ingress` of the old one.

Watch it with `kubectl get trussinstance truss-restored -o yaml`. The `DependenciesReady` condition says
what it is waiting for:

| Reason | What to do |
|---|---|
| `RestoreTargetNotArchived` | Wait. The log file with that moment is not stored yet |
| `RestoreTargetTooEarly` | Choose a moment after the one in the message |
| `RestoreTargetInFuture` | Check the time zone. `Z` means UTC |
| `EncryptionKeyMissing` | The old instance is gone. Create the Secret in the message with the key you saved |
| `RestoreFailing` | Read the log named in the message. The bucket can't be reached, has no full copy from before that moment, ends before it, or already has a folder from a deleted instance with this name |
| `BarmanPluginNotInstalled` | Install the plugin |

`restore` only works on a new instance, so to try another moment, delete the restored one and make
another with a new name. A name can't be used twice in the same bucket folder, because the backups of the
first one are still there.

You can repeat our test with
[drill-pitr.sh](https://github.com/binarysquadd/truss/blob/main/operator/hack/drill-pitr.sh). It counts
the rows before and after a restore, and times each step.

### What to know before you use the copy

- **It is a complete, running Truss.** Webhooks and scheduled jobs saved in the database run there too.
- **Files are not included.** Storage objects are not in the Postgres backup.
- **The whole database server goes back**, with every organization on it.
- **If the old instance is gone, the restore uses Postgres 18.** A backup from another major version
    then can't be opened. While the old one exists, Truss uses its version.

## Moving from the older backup setup

Earlier Truss versions used the backup support inside CloudNativePG, which **CloudNativePG 1.32
removes**. To move, install the plugin. The operator notices, switches the database over, and removes
the old settings. The bucket and folder stay the same, so your existing backups still restore.

Pods restart once during the switch. Until you install the plugin, the old setup keeps running, and the
`DatabaseArchived` condition reminds you. Do it before you upgrade CloudNativePG to 1.32.
