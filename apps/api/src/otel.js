/**
 * OpenTelemetry bootstrap (unified SDK).
 *
 * Loaded BEFORE the app via `node --import ./src/otel.js src/index.js` so the OTEL global
 * providers are installed before app modules create instruments, and the auto-instrumentations
 * can patch http / express / pg / ioredis as they load.
 *
 * Signal policy ("instrument, don't impose"):
 *   - METRICS are ALWAYS on: a Prometheus scrape endpoint (/metrics, served by the app) works with
 *     zero config, and metrics are ALSO pushed via OTLP when an endpoint is configured.
 *   - TRACES (and OTLP metric push) are opt-in, gated by OTEL_EXPORTER_OTLP_ENDPOINT
 *     (or OTEL_TRACES_EXPORTER=console for debug).
 *
 * All behavior follows standard OTEL_* env vars (service name, sampling, headers).
 */
import { register } from "node:module";
import { metrics } from "@opentelemetry/api";
import { MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { PrometheusExporter } from "@opentelemetry/exporter-prometheus";
import { resourceFromAttributes } from "@opentelemetry/resources";

// ESM auto-instrumentation: register the import-in-the-middle loader hook so OTEL can patch
// ES-module imports (e.g. `import pino from "pino"`). This module is loaded via `node --import`
// before the app, so the hook is active before the app imports pino. Without it, only CJS deps
// reached through `require` get patched (http/express/pg still trace), but pino's log→OTLP
// bridge silently no-ops and logs never leave the process.
register("@opentelemetry/instrumentation/hook.mjs", import.meta.url);

const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
const consoleMode = process.env.OTEL_TRACES_EXPORTER === "console";
const serviceName = process.env.OTEL_SERVICE_NAME || "truss-api";
const resource = resourceFromAttributes({ "service.name": serviceName });

// ── Metrics: always on ─────────────────────────────────────────────────────
// Prometheus pull (preventServerStart: the app serves /metrics itself via the
// exporter's request handler, so we keep one HTTP server on :8787) + optional OTLP push.
const prometheusExporter = new PrometheusExporter({ preventServerStart: true });
const metricReaders = [prometheusExporter];
if (endpoint) {
  const { OTLPMetricExporter } = await import("@opentelemetry/exporter-metrics-otlp-http");
  metricReaders.push(new PeriodicExportingMetricReader({ exporter: new OTLPMetricExporter() }));
}
// RED histogram buckets are pinned via the instrument's `advice` in lib/metrics.js.
const meterProvider = new MeterProvider({ resource, readers: metricReaders });
metrics.setGlobalMeterProvider(meterProvider);
// Shared with lib/metrics.js's /metrics handler (otel.js loads before the app bundle).
globalThis.__trussPrometheusExporter = prometheusExporter;

// Node runtime metrics (event-loop delay/utilization, GC, heap) — always on, via the
// global MeterProvider. Replaces prom-client's collectDefaultMetrics.
const { registerInstrumentations } = await import("@opentelemetry/instrumentation");
const { RuntimeNodeInstrumentation } = await import("@opentelemetry/instrumentation-runtime-node");
registerInstrumentations({ instrumentations: [new RuntimeNodeInstrumentation({ monitoringPrecision: 5000 })] });

process.on("SIGTERM", () => { meterProvider.shutdown().catch(() => {}); });

// ── Traces (+ OTLP metric push already wired above): opt-in ────────────────
if (endpoint || consoleMode) {
  const { NodeSDK } = await import("@opentelemetry/sdk-node");
  const { getNodeAutoInstrumentations } = await import("@opentelemetry/auto-instrumentations-node");
  const { ConsoleSpanExporter, SimpleSpanProcessor, BatchSpanProcessor } = await import("@opentelemetry/sdk-trace");
  const { OTLPTraceExporter } = await import("@opentelemetry/exporter-trace-otlp-http");

  const spanProcessor = consoleMode
    ? new SimpleSpanProcessor({ exporter: new ConsoleSpanExporter() })
    : new BatchSpanProcessor({ exporter: new OTLPTraceExporter() });

  // Logs: when an OTLP endpoint is set, ship pino logs as OTLP. instrumentation-pino bridges
  // pino → the Logs SDK AND injects trace_id/span_id into the stdout lines, so lib/logger.js
  // needs no manual trace mixin.
  const logRecordProcessors = [];
  if (endpoint) {
    const { BatchLogRecordProcessor } = await import("@opentelemetry/sdk-logs");
    const { OTLPLogExporter } = await import("@opentelemetry/exporter-logs-otlp-http");
    logRecordProcessors.push(new BatchLogRecordProcessor({ exporter: new OTLPLogExporter() }));
  }

  // Metrics are already set up above; stop the SDK from starting a second pipeline.
  process.env.OTEL_METRICS_EXPORTER = "none";
  const sdk = new NodeSDK({
    resource,
    spanProcessors: [spanProcessor],
    logRecordProcessors,
    instrumentations: [
      getNodeAutoInstrumentations({
        // fs spans are extremely chatty and rarely useful; everything else stays on.
        "@opentelemetry/instrumentation-fs": { enabled: false },
      }),
    ],
  });

  sdk.start();
  process.stderr.write(`[otel] tracing enabled → ${consoleMode ? "console" : endpoint}\n`);
  process.on("SIGTERM", () => { sdk.shutdown().catch(() => {}); });
}
