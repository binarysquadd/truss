---
title: Observability
description: "Metrics, logs, traces, dashboards and alerts from Truss. Connect your own monitoring, or run the included stack."
---

Truss reports on itself in open formats, so the monitoring you already have can read it. Nothing
leaves your install until you ask, and each part can be used alone.

| Signal | Available from the start | Sent when you turn it on |
|---|---|---|
| Metrics | Prometheus format at `/metrics` on the API | OTLP |
| Logs | JSON on the container's output, secrets removed | OTLP |
| Traces | | OTLP |

OTLP is the OpenTelemetry protocol. Log lines written during a request carry its `trace_id`, so you
can go from a slow request to its logs.

!!! warning

    `/metrics` has no login. Keep the API's port 8787 on your private network. The console's port does
    not serve it.

## Connect what you already use

Set these on the API. With Compose they go in `.env.selfhosted`. For Kubernetes, see
[below](#kubernetes).

=== "Collector or Alloy"

    ```bash
    OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318
    ```

    A collector is the most flexible choice: Truss sends everything to one place, and the collector
    passes it on to any product.

=== "Grafana Cloud"

    Copy both values from **OpenTelemetry** in your Grafana Cloud stack:

    ```bash
    OTEL_EXPORTER_OTLP_ENDPOINT=https://otlp-gateway-<region>.grafana.net/otlp
    OTEL_EXPORTER_OTLP_HEADERS=Authorization=Basic%20<token>
    ```

=== "VictoriaMetrics"

    ```bash
    OTEL_EXPORTER_OTLP_METRICS_ENDPOINT=http://victoriametrics:8428/opentelemetry/v1/metrics
    OTEL_EXPORTER_OTLP_LOGS_ENDPOINT=http://victorialogs:9428/insert/opentelemetry/v1/logs
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://victoriatraces:10428/insert/opentelemetry/v1/traces
    ```

    Start VictoriaMetrics with `-opentelemetry.usePrometheusNaming`, so that metric names match the
    Truss dashboard and alerts. Leave out any line you do not need.

=== "Datadog"

    With the Datadog Agent, turn on its OTLP receiver and point Truss at it:

    ```bash
    OTEL_EXPORTER_OTLP_ENDPOINT=http://datadog-agent:4318
    OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=delta
    ```

    The Agent ignores OTLP logs unless both `logs_enabled` and `otlp_config.logs.enabled` are `true`.

    Without an Agent, send directly. Use the addresses for your Datadog site:

    ```bash
    OTEL_EXPORTER_OTLP_METRICS_ENDPOINT=https://otlp.datadoghq.com/v1/metrics
    OTEL_EXPORTER_OTLP_LOGS_ENDPOINT=https://otlp.datadoghq.com/v1/logs
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=https://otlp.datadoghq.com/v1/traces
    OTEL_EXPORTER_OTLP_HEADERS=dd-api-key=<key>
    OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=delta
    ```

    Datadog drops counters sent without the `delta` setting. The included dashboard and alerts are
    written for Prometheus, so in Datadog you would build your own.

=== "Prometheus"

    Scrape `truss-api:8787/metrics`. There is nothing to set on Truss. The alerts are in
    [alerts.yaml](https://github.com/binarysquadd/truss/blob/main/charts/truss/files/observability/alerts.yaml)
    and the Grafana dashboard is
    [truss-api.json](https://github.com/binarysquadd/truss/blob/main/charts/truss/dashboards/truss-api.json).

!!! warning

    Collect metrics one way. If you scrape `/metrics` and also send metrics to the same database, every
    number is counted twice. To keep scraping while you send logs and traces, set
    `OTEL_METRICS_EXPORTER=none`.

## Turn parts off

| To stop | Set |
|---|---|
| Sending one signal | `OTEL_TRACES_EXPORTER=none`, `OTEL_METRICS_EXPORTER=none` or `OTEL_LOGS_EXPORTER=none` |
| All of it, including `/metrics` | `OTEL_SDK_DISABLED=true` |
| Most traces, to save space | `OTEL_TRACES_SAMPLER=parentbased_traceidratio` and `OTEL_TRACES_SAMPLER_ARG=0.1` keeps one in ten |

Logs always go to the container's output. `LOG_LEVEL` controls how many.

Other standard OpenTelemetry settings work too, such as `OTEL_SERVICE_NAME`,
`OTEL_RESOURCE_ATTRIBUTES=deployment.environment.name=production` and
`OTEL_EXPORTER_OTLP_PROTOCOL` (`http/protobuf` unless you change it, or `http/json` or `grpc`).

## Kubernetes

### Helm

Every option is off until you set it:

```yaml
observability:
  otlpEndpoint: http://otel-collector.monitoring:4318
  serviceMonitor: { enabled: true }    # Prometheus scrapes /metrics
  prometheusRule: { enabled: true }    # the alerts
  grafanaDashboard: { enabled: true }  # the dashboard, for the Grafana sidecar

api:
  extraEnv:                            # any other OTEL_* setting
    - name: OTEL_METRICS_EXPORTER      # Prometheus already scrapes them
      value: none
    - name: OTEL_EXPORTER_OTLP_HEADERS
      valueFrom: { secretKeyRef: { name: my-otlp, key: headers } }
  podAnnotations: {}                   # for agents that find pods by annotation
```

`serviceMonitor` and `prometheusRule` need the Prometheus operator, for example from
kube-prometheus-stack.

### Operator

```yaml
spec:
  observability:
    otlpEndpoint: http://otel-collector.monitoring:4318
    serviceMonitor: true
    prometheusRule: true
    grafanaDashboard: true
  components:
    api:
      podTemplate:                     # any other OTEL_* setting
        spec:
          containers:
            - name: api
              env:
                - name: OTEL_METRICS_EXPORTER
                  value: none
```

Turning an option off removes what it created.

## The included stack

If you have no monitoring yet, Truss can run Grafana, Prometheus, Loki and Tempo for you.

**Docker Compose.** In your install folder, get the extra files and start again with both Compose
files:

```bash
curl -fsSL https://github.com/binarysquadd/truss/archive/refs/heads/main.tar.gz | \
  tar xz --strip-components=1 truss-main/docker-compose.observability.yml \
    truss-main/charts/truss/files truss-main/charts/truss/dashboards truss-main/selfhosted/observability

docker compose -f docker-compose.selfhosted.yml -f docker-compose.observability.yml \
  --env-file .env.selfhosted up -d
```

Open Grafana at `http://localhost:3001`. It has no login, so it only accepts connections from the
same machine.

**Helm.** Set `observability.backends.enabled=true`, then run
`kubectl -n truss port-forward svc/grafana 3001:3000`. This copy keeps its data in temporary
storage, so history is lost when a pod restarts. For production, connect a monitoring system of your
own.

## Dashboard and alerts

The **Truss API** dashboard shows traffic, errors, latency, database connections, memory, backups
and webhooks.

| Alert | Fires when |
|---|---|
| `TrussApiErrorBudgetBurnFast` | Errors would use up a month's allowance (0.5% of requests) in about two days |
| `TrussApiErrorBudgetBurnSlow` | The same, in about five days |
| `TrussApiHighLatencyP95` | One request in twenty takes over 500 ms, for 10 minutes |
| `TrussApiNoMetrics` | No metrics arrive for 10 minutes |
| `TrussApiDbPoolSaturated` | Requests wait for a database connection for 5 minutes |
| `TrussBackupFailed` | A backup failed in the last hour |
| `TrussWebhooksFailing` | Over half of webhook deliveries fail for 15 minutes |
| `TrussDatabaseFailover` | The operator's managed Postgres lost its primary and a replica took over |
| `TrussDatabaseNotRedundant` | The operator's managed Postgres misses an instance for 15 minutes |
| `TrussDatabaseArchivingStopped` | The operator's managed Postgres has not stored its changes in the backup bucket for 10 minutes |

The last three need the operator's own metrics.

The included stack shows alerts in Prometheus and Grafana, but does not message anyone. For that,
connect an Alertmanager or a Grafana contact point.

## What is recorded

Traces include the text of SQL queries and the addresses your webhooks call, so treat your tracing
system as you would your logs. Tokens and signatures in links are removed. These signals cover the
Truss API. The database, storage and sign-in services report separately, each in its own way.
