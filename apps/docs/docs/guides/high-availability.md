---
title: High Availability
description: "Understand what the default deployment gives you, and how to run Postgres with replicas and automatic failover."
---

Truss talks to Postgres over a single `DATABASE_URL`. That means **HA is a property
of the Postgres you point it at**, not of Truss itself, which is exactly what you
want: use whatever database high-availability story you already trust.

## What the default deployment gives you

Both shipped deployments run a **single Postgres instance**:

- **Docker Compose** (`docker-compose.selfhosted.yml`) , one `postgres` container.
- **Helm chart** (`charts/truss`) , one Postgres `StatefulSet`, `replicas: 1`.

This is deliberate: it runs anywhere, it's cheap, and it's the right default for a
homelab, a single VPS, or an evaluation. It has **no failover**, if that Postgres
goes down, Truss is down until it comes back. Take regular backups (see
[Branching & Backups](branching.md)).

!!! note

    Setting `replicas: 2` on the default StatefulSet does **not** give you HA , it's a
    plain StatefulSet, not a replication-aware operator. For real HA use one of the
    options below.

## Option 1 , managed Postgres (recommended for most)

The simplest path: don't self-manage HA at all. Point `DATABASE_URL` at a managed
Postgres (Amazon RDS / Aurora, Cloud SQL, Neon, Supabase, Crunchy Bridge). They
handle replication, automatic failover, backups, and PITR for you.

```bash
DATABASE_URL=postgres://user:pass@your-managed-host:5432/truss?sslmode=require
```

Nothing else in Truss changes. This is the least operational burden and the safest
choice unless you specifically want to run the database yourself.

## Option 2 , run Postgres under an operator (self-managed HA)

If you want HA on your own Kubernetes cluster, run Postgres under a replication
operator such as [CloudNativePG](https://cloudnative-pg.io) (CNPG) and point
`DATABASE_URL` at the operator's read-write Service. CNPG gives you streaming
replicas and **operator-driven automatic failover** with no extra tooling.

```yaml
# a CloudNativePG Cluster (NOT the Truss chart), e.g. instances: 3
apiVersion: postgresql.cnpg.io/v1
kind: Cluster
metadata:
  name: truss-postgres
spec:
  instances: 3        # 1 primary + 2 streaming replicas
```

CNPG then manages three Services , `*-rw` (primary, use this in `DATABASE_URL`),
`*-ro` (replicas), `*-r` (any). It also pairs cleanly with a PgBouncer `Pooler`
(`type: rw`), which follows the primary automatically.

### What failover does

If the primary becomes unhealthy, the operator:

1. **Promotes** the most up-to-date replica to primary.
2. **Repoints the `-rw` Service** at the new primary automatically.
3. **Rejoins** the old primary as a replica once it recovers.

Because Truss and any pooler connect through the `-rw` Service (not a pod), they
follow the new primary with **no config change** , a brief blip during promotion,
then reconnect.

### Async vs sync replicas

Replication is **asynchronous** by default: fast, but a failover can lose the last
few transactions that hadn't reached the promoted replica (a small RPO window). For
**zero data loss**, require a synchronous replica (trades a little write latency):

```yaml
spec:
  instances: 3
  postgresql:
    synchronous:
      method: any
      number: 1     # at least one replica must confirm each commit
```

!!! warning "Replicas on one node are not fault tolerance"

    Running all instances on a **single node** gives you the failover mechanism and read
    scaling, but not real HA , if the node dies, every copy dies with it. Real HA needs
    instances spread across **separate nodes / availability zones**.

!!! note "Failover is tuned for safety, not speed"

    CNPG waits to confirm the primary is genuinely unhealthy before promoting, and lets
    a gracefully-stopped primary drain first, so a clean shutdown can take longer to
    fail over than a hard crash. Tune `failoverDelay` / `switchoverDelay` if you need
    faster promotion.

## Option 3: Operator-managed HA

The [Truss operator](https://github.com/binarysquadd/truss) wires all three tiers of HA from a
single `TrussInstance` custom resource, so you don't hand-assemble the CNPG cluster, the app
Deployments, and the disruption budgets yourself.

### Managed Postgres HA

Set `dependencies.postgres.mode: managed` and the operator provisions a CloudNativePG cluster
for you: the same streaming-replica + automatic-failover setup as Option 2, without authoring
the `Cluster` manifest. The instance count follows the app-tier `scaling.profile`:

```yaml
apiVersion: apps.truss.binarysquad.org/v1beta1
kind: TrussInstance
metadata:
  name: truss
spec:
  scaling:
    profile: medium        # small → 1 instance; medium / large → a 3-instance HA cluster
  dependencies:
    postgres:
      mode: managed        # operator provisions a CloudNativePG cluster
```

The `small` profile gets a single Postgres instance; `medium` and `large` get a 3-instance HA
cluster. Replicas don't help against a wrong
`DELETE`, which reaches them too. For that, turn on [point-in-time recovery](point-in-time-recovery.md).

### What happens when the primary fails

The managed cluster needs CloudNativePG 1.30 or newer. Failover is its job. Truss sets it up safely,
then tells you what happened.

- **Only one replica can take over.** A replica must hold a lock in Kubernetes before it becomes the
    primary.
- **A cut-off primary stops itself.** A primary that can reach neither Kubernetes nor another
    instance shuts down, so two servers never accept writes for long.
- **Confirmed writes survive.** By default, a write is confirmed only once a replica also has it, and
    only a replica known to have every confirmed write is promoted.

A failed Postgres process is replaced within seconds. A node that disappears takes about 100 seconds,
because Kubernetes first has to decide that it is gone. You can repeat our test with
[drill-failover.sh](https://github.com/binarysquadd/truss/blob/main/operator/hack/drill-failover.sh).

Keeping confirmed writes has a cost: each write waits for a replica, and writes pause while no replica is
reachable. If you prefer speed over the last few writes, choose `fast`:

```yaml
spec:
  resilience:
    databaseDurability: fast   # default: safe
```

See the state of the database, and the last change of primary:

```bash
kubectl get trussinstance truss -o jsonpath='{.status.database}'
```

| Field | Meaning |
|---|---|
| `primary` | The instance accepting writes |
| `timeline` | Goes up by one at each promotion. If two instances claim to be primary, the higher one is right |
| `ready`, `desired` | Running instances, and how many there should be |
| `lastChange` | When the primary last moved, between which instances, and whether it was a `Failover` or a planned `Switchover` |

The `DatabaseRedundant` condition is `False` while an instance is missing. Truss keeps serving
meanwhile, and shows the phase `Degraded`. Two alerts, `TrussDatabaseFailover` and
`TrussDatabaseNotRedundant`, report the same if you collect the operator's metrics.

### Move the primary on purpose

Before maintenance on a node, move the primary yourself. It is quicker than a failover, and nothing
is lost. With the [CloudNativePG plugin](https://cloudnative-pg.io/docs/current/kubectl-plugin):

```bash
kubectl cnpg promote truss-pg truss-pg-2
```

### Postgres version

New clusters run Postgres 18 with pgvector. An existing cluster keeps the version it has: Truss never
changes it for you.

### App-tier HA

Scale and protect the API and dashboard tiers directly on the CR:

```yaml
spec:
  components:
    api:
      replicas: 3
    dashboard:
      replicas: 3
  resilience:
    pdb: {}               # a PodDisruptionBudget per component
    topologySpread: true  # spread pods across zones / nodes
```

`components.{api,dashboard}.replicas` set the pod counts, `resilience.pdb` adds a
PodDisruptionBudget per component so voluntary disruptions can't take a tier down, and
`resilience.topologySpread` spreads pods across zones and nodes.

### The operator itself runs HA

The operator Deployment ships with **2 replicas and leader election**, so one replica is always
active while the other stands by, plus its own PodDisruptionBudget (`minAvailable: 1`). A node
drain or a single pod failure never leaves your `TrussInstance` resources unreconciled.
