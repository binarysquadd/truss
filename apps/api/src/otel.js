/**
 * OpenTelemetry bootstrap. Loaded before the app: `node --import ./src/otel.js src/index.js`.
 *
 * "Instrument, don't impose":
 *   - /metrics (Prometheus) and JSON logs on stdout always work, with no configuration.
 *   - Pushing traces, metrics and logs over OTLP starts when an OTLP endpoint is set, for all
 *     signals (OTEL_EXPORTER_OTLP_ENDPOINT) or one (OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, ...).
 *   - OTEL_{TRACES,METRICS,LOGS}_EXPORTER=none turns one signal off; OTEL_SDK_DISABLED=true, everything.
 *
 * Other standard OTEL_* variables (headers, protocol, sampling, resource attributes) work as documented
 * by OpenTelemetry. The default protocol is http/protobuf, which every major backend accepts.
 */
import { register } from "node:module";
import { hostname } from "node:os";
import { metrics } from "@opentelemetry/api";
import { MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { PrometheusExporter } from "@opentelemetry/exporter-prometheus";
import { defaultResource, detectResources, envDetector, hostDetector, resourceFromAttributes } from "@opentelemetry/resources";

const env = (name) => process.env[name]?.trim() || "";
const SIGNALS = ["TRACES", "METRICS", "LOGS"];
const disabled = env("OTEL_SDK_DISABLED").toLowerCase() === "true";

// A signal without an endpoint is off, instead of the SDK default of pushing to localhost.
for (const signal of SIGNALS) {
  const hasEndpoint = env("OTEL_EXPORTER_OTLP_ENDPOINT") || env(`OTEL_EXPORTER_OTLP_${signal}_ENDPOINT`);
  if (!env(`OTEL_${signal}_EXPORTER`)) process.env[`OTEL_${signal}_EXPORTER`] = hasEndpoint ? "otlp" : "none";
}
const isOn = (signal) => env(`OTEL_${signal}_EXPORTER`) !== "none";

async function otlpMetricExporter() {
  const protocol = env("OTEL_EXPORTER_OTLP_METRICS_PROTOCOL") || env("OTEL_EXPORTER_OTLP_PROTOCOL");
  const { OTLPMetricExporter } =
    protocol === "grpc" ? await import("@opentelemetry/exporter-metrics-otlp-grpc")
    : protocol === "http/json" ? await import("@opentelemetry/exporter-metrics-otlp-http")
    : await import("@opentelemetry/exporter-metrics-otlp-proto");
  return new OTLPMetricExporter();
}

if (!disabled) {
  // Without this hook, pino is not patched (it is an ES import) and logs never leave the process.
  register("@opentelemetry/instrumentation/hook.mjs", import.meta.url);

  // The instance id keeps replicas apart; on Kubernetes the hostname is the pod name.
  const resource = defaultResource()
    .merge(resourceFromAttributes({ "service.name": "truss-api", "service.instance.id": hostname() }))
    .merge(detectResources({ detectors: [hostDetector, envDetector] }));

  // The app serves /metrics itself, so the exporter must not open its own port.
  const prometheusExporter = new PrometheusExporter({ preventServerStart: true });
  globalThis.__trussPrometheusExporter = prometheusExporter;
  const readers = [prometheusExporter];
  if (env("OTEL_METRICS_EXPORTER") === "otlp") {
    const exportIntervalMillis = Number(env("OTEL_METRIC_EXPORT_INTERVAL")) || 60_000;
    const exportTimeoutMillis = Math.min(Number(env("OTEL_METRIC_EXPORT_TIMEOUT")) || 30_000, exportIntervalMillis);
    readers.push(new PeriodicExportingMetricReader({ exporter: await otlpMetricExporter(), exportIntervalMillis, exportTimeoutMillis }));
  }
  const meterProvider = new MeterProvider({ resource, readers });
  metrics.setGlobalMeterProvider(meterProvider);

  const { registerInstrumentations } = await import("@opentelemetry/instrumentation");
  const { RuntimeNodeInstrumentation } = await import("@opentelemetry/instrumentation-runtime-node");
  registerInstrumentations({ instrumentations: [new RuntimeNodeInstrumentation({ monitoringPrecision: 5000 })] });

  let sdk;
  if (isOn("TRACES") || isOn("LOGS")) {
    const { NodeSDK } = await import("@opentelemetry/sdk-node");
    const { getNodeAutoInstrumentations } = await import("@opentelemetry/auto-instrumentations-node");
    const secretParams = ["X-Amz-Signature", "X-Amz-Credential", "apikey", "api_key", "token", "access_token", "code", "state"];
    sdk = new NodeSDK({
      resource,
      autoDetectResources: false,
      metricReaders: [],
      instrumentations: [
        getNodeAutoInstrumentations({
          "@opentelemetry/instrumentation-fs": { enabled: false },
          "@opentelemetry/instrumentation-runtime-node": { enabled: false },
          "@opentelemetry/instrumentation-http": {
            // Probes and scrapes would bury real requests.
            ignoreIncomingRequestHook: (req) => ["/metrics", "/api/health"].includes(req.url?.split("?")[0]),
            redactedQueryParams: secretParams,
            redactedQueryParamsServer: secretParams,
          },
        }),
      ],
    });
    sdk.start();
  }
  const pushing = SIGNALS.filter(isOn).map((s) => s.toLowerCase());
  if (pushing.length) process.stderr.write(`[otel] exporting ${pushing.join(", ")}\n`);

  // Called by the app's graceful shutdown, so the last spans and logs are sent before exit.
  globalThis.__trussTelemetryShutdown = () =>
    Promise.race([
      Promise.allSettled([sdk?.shutdown(), meterProvider.shutdown()]),
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ]);
}
