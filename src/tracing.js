const config = require('./config');

let sdkInstance = null;
let apiMod = null;
let wsActiveCounter = null;
let wsMessagesCounter = null;
let wsDropCounter = null;
let grpcReconnectCounter = null;

function parseOtlpHeaders(rawHeaders) {
  const headers = {};
  if (!rawHeaders) return headers;
  for (const pair of rawHeaders.split(',')) {
    const trimmed = pair.trim();
    const idx = trimmed.indexOf('=');
    if (idx <= 0) continue;
    const key = trimmed.slice(0, idx).trim();
    const val = decodeURIComponent(trimmed.slice(idx + 1).trim());
    headers[key] = val;
  }
  return headers;
}

function normalizeEndpoint(baseUrl, signalPath) {
  const clean = baseUrl.trim().replace(/\/+$/, '');
  if (clean.endsWith(signalPath)) return clean;
  return `${clean}${signalPath}`;
}

function initTracing() {
  if (sdkInstance) return true;

  if (!config.OTEL_ENABLED || !config.OTEL_EXPORTER_OTLP_ENDPOINT) {
    console.log('[OTel] Export disabled (OTEL_ENABLED=false or no OTLP endpoint configured).');
    return false;
  }

  try {
    apiMod = require('@opentelemetry/api');
    const { NodeSDK } = require('@opentelemetry/sdk-node');
    const { getNodeAutoInstrumentations } = require('@opentelemetry/auto-instrumentations-node');
    const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-http');
    const { OTLPMetricExporter } = require('@opentelemetry/exporter-metrics-otlp-http');
    const { PeriodicExportingMetricReader } = require('@opentelemetry/sdk-metrics');
    const resourcesMod = require('@opentelemetry/resources');

    const resourceAttrs = {
      'service.name': config.OTEL_SERVICE_NAME,
      'deployment.environment': config.ENV,
    };
    const resource =
      typeof resourcesMod.resourceFromAttributes === 'function'
        ? resourcesMod.resourceFromAttributes(resourceAttrs)
        : new resourcesMod.Resource(resourceAttrs);

    const headers = parseOtlpHeaders(config.OTEL_EXPORTER_OTLP_HEADERS);
    const traceExporter = new OTLPTraceExporter({
      url: normalizeEndpoint(config.OTEL_EXPORTER_OTLP_ENDPOINT, '/v1/traces'),
      headers,
    });
    const metricReader = new PeriodicExportingMetricReader({
      exporter: new OTLPMetricExporter({
        url: normalizeEndpoint(config.OTEL_EXPORTER_OTLP_ENDPOINT, '/v1/metrics'),
        headers,
      }),
      exportIntervalMillis: Math.max(5000, config.OTEL_METRIC_EXPORT_INTERVAL_MS),
    });

    const sdkConfig = {
      resource,
      traceExporter,
      metricReader,
      instrumentations: [
        getNodeAutoInstrumentations({
          '@opentelemetry/instrumentation-fs': { enabled: false },
        }),
      ],
    };

    try {
      const { BatchLogRecordProcessor } = require('@opentelemetry/sdk-logs');
      const { OTLPLogExporter } = require('@opentelemetry/exporter-logs-otlp-http');
      sdkConfig.logRecordProcessor = new BatchLogRecordProcessor(
        new OTLPLogExporter({
          url: normalizeEndpoint(config.OTEL_EXPORTER_OTLP_ENDPOINT, '/v1/logs'),
          headers,
        })
      );
    } catch (_) {
      // Optional log exporter
    }

    sdkInstance = new NodeSDK(sdkConfig);
    sdkInstance.start();

    const meter = apiMod.metrics.getMeter('sentio.gateway');
    wsActiveCounter = meter.createUpDownCounter('sentio.ws.connections.active', {
      description: 'Active live WebSocket sessions in gateway',
    });
    wsMessagesCounter = meter.createCounter('sentio.ws.messages.total', {
      description: 'WebSocket frames processed by gateway',
    });
    wsDropCounter = meter.createCounter('sentio.ws.dropped_backpressure.total', {
      description: 'WebSocket frames dropped due to backpressure',
    });
    grpcReconnectCounter = meter.createCounter('sentio.grpc.reconnects.total', {
      description: 'gRPC session failover reconnect attempts',
    });

    console.log(
      `[OTel] Global OTLP export active (service=${config.OTEL_SERVICE_NAME}, env=${config.ENV})`
    );
    return true;
  } catch (err) {
    console.warn('[OTel] Initialization skipped:', err.message);
    return false;
  }
}

function getTracer() {
  if (!apiMod) return null;
  return apiMod.trace.getTracer('sentio.gateway');
}

function injectTraceCarrier(carrier = {}) {
  try {
    if (!apiMod) return carrier;
    apiMod.propagation.inject(apiMod.context.active(), carrier);
  } catch (_) {}
  return carrier;
}

function recordWsConnectionDelta(delta) {
  try {
    if (wsActiveCounter) wsActiveCounter.add(delta);
  } catch (_) {}
}

function recordWsMessage(direction, kind = 'json') {
  try {
    if (wsMessagesCounter) wsMessagesCounter.add(1, { direction, kind });
  } catch (_) {}
}

function recordWsBackpressureDrop() {
  try {
    if (wsDropCounter) wsDropCounter.add(1);
  } catch (_) {}
}

function recordGrpcReconnect() {
  try {
    if (grpcReconnectCounter) grpcReconnectCounter.add(1);
  } catch (_) {}
}

async function shutdownTracing() {
  if (!sdkInstance) return;
  try {
    await sdkInstance.shutdown();
  } catch (err) {
    console.warn('[OTel] Shutdown error:', err.message);
  } finally {
    sdkInstance = null;
  }
}

module.exports = {
  initTracing,
  shutdownTracing,
  getTracer,
  injectTraceCarrier,
  recordWsConnectionDelta,
  recordWsMessage,
  recordWsBackpressureDrop,
  recordGrpcReconnect,
};
