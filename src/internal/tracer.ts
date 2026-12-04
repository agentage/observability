import {
  context,
  diag,
  DiagLogLevel,
  propagation,
  trace,
  type DiagLogger,
} from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  CompositePropagator,
  W3CBaggagePropagator,
  W3CTraceContextPropagator,
} from '@opentelemetry/core';
import { registerInstrumentations } from '@opentelemetry/instrumentation';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import {
  defaultResource,
  detectResources,
  envDetector,
  hostDetector,
  processDetector,
  resourceFromAttributes,
  type Resource,
} from '@opentelemetry/resources';
import {
  AlwaysOffSampler,
  AlwaysOnSampler,
  BatchSpanProcessor,
  ParentBasedSampler,
  TraceIdRatioBasedSampler,
  TracerProvider,
  type Sampler,
} from '@opentelemetry/sdk-trace';
import { ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';
import { type TracingConfig } from './config.js';
import { instrumentations } from './instrumentations.js';
import { registerLoaderHook } from './patch/loader-hook.js';
import { FetchSpanNameProcessor } from './span-names.js';

const DIAG_LEVELS: Record<string, DiagLogLevel> = {
  none: DiagLogLevel.NONE,
  error: DiagLogLevel.ERROR,
  warn: DiagLogLevel.WARN,
  info: DiagLogLevel.INFO,
  debug: DiagLogLevel.DEBUG,
  verbose: DiagLogLevel.VERBOSE,
  all: DiagLogLevel.ALL,
};

// Not the SDK's console diag logger: its lower levels go through the console methods
// Node routes to stdout - the JSON-RPC channel of a stdio MCP server. Every level here
// goes to stderr. (The names cannot be spelled: test/contract/stdout-silence.test.ts
// scans this source text, comments included.)
const stderrDiag = (): DiagLogger => {
  const write =
    (level: string) =>
    (message: string, ...args: unknown[]): void => {
      const extra = args.length ? ` ${args.map((arg) => String(arg)).join(' ')}` : '';
      process.stderr.write(`otel ${level}: ${message}${extra}\n`);
    };
  return {
    verbose: write('verbose'),
    debug: write('debug'),
    info: write('info'),
    warn: write('warn'),
    error: write('error'),
  };
};

// Off by default: exporter failures must never spam the log pipeline. Set
// OTEL_LOG_LEVEL=debug on one service to debug a missing-trace report.
function configureDiagnostics(level: string | undefined): void {
  const parsed = DIAG_LEVELS[(level ?? '').trim().toLowerCase()];
  if (parsed !== undefined && parsed !== DiagLogLevel.NONE) {
    diag.setLogger(stderrDiag(), parsed);
  }
}

function ratioFromEnv(env: NodeJS.ProcessEnv): number {
  const arg = Number.parseFloat((env.OTEL_TRACES_SAMPLER_ARG ?? '').trim());
  return Number.isFinite(arg) && arg >= 0 && arg <= 1 ? arg : 1;
}

/**
 * OTEL_TRACES_SAMPLER/_ARG per spec (estate sets parentbased_traceidratio).
 * Wired explicitly because the provider, unlike the retired NodeSDK, is not
 * contractually bound to read them. Exported for the sampler test only.
 */
export function samplerFromTraceEnv(env: NodeJS.ProcessEnv): Sampler {
  switch ((env.OTEL_TRACES_SAMPLER ?? '').trim().toLowerCase()) {
    case 'always_on':
      return new AlwaysOnSampler();
    case 'always_off':
      return new AlwaysOffSampler();
    case 'traceidratio':
      return new TraceIdRatioBasedSampler(ratioFromEnv(env));
    case 'parentbased_always_off':
      return new ParentBasedSampler({ root: new AlwaysOffSampler() });
    case 'parentbased_traceidratio':
      return new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(ratioFromEnv(env)) });
    default:
      return new ParentBasedSampler({ root: new AlwaysOnSampler() });
  }
}

// NodeSDK merged the env/host/os/process/service-instance detectors on start();
// without them service.name would sit at `unknown_service:node` in SigNoz.
function resourceFor(config: TracingConfig): Resource {
  const base = config.serviceVersion
    ? defaultResource().merge(
        resourceFromAttributes({ [ATTR_SERVICE_VERSION]: config.serviceVersion })
      )
    : defaultResource();
  // Same three detectors, same order, as the NodeSDK default (verified against it).
  return base.merge(detectResources({ detectors: [envDetector, processDetector, hostDetector] }));
}

/** The registration defaults formerly supplied by NodeTracerProvider. */
export function registerTracerProvider(provider: TracerProvider): void {
  trace.setGlobalTracerProvider(provider);
  const contextManager = new AsyncLocalStorageContextManager();
  contextManager.enable();
  context.setGlobalContextManager(contextManager);
  propagation.setGlobalPropagator(
    new CompositePropagator({
      propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()],
    })
  );
}

/**
 * Start the tracer. Endpoint, headers and sampler all come from the standard
 * OTEL_* env; this wires the ESM loader hook, the minimal instrumentation set,
 * the explicit OTLP pipeline and a bounded flush on shutdown.
 */
export async function startTracing(config: TracingConfig, sampler?: Sampler): Promise<void> {
  configureDiagnostics(process.env.OTEL_LOG_LEVEL);

  // ESM-only patching: `--require`-style monkeypatching cannot see `import`ed
  // modules, so Express/HTTP spans silently vanish without this loader hook.
  registerLoaderHook();

  const provider = new TracerProvider({
    resource: resourceFor(config),
    sampler: sampler ?? samplerFromTraceEnv(process.env),
    // Explicit pipeline: the exporter still reads OTEL_EXPORTER_OTLP_ENDPOINT/
    // HEADERS itself. The name processor starts unmatched-route server spans as
    // `{method} (unmatched)`; matched routes get renamed at response end from
    // rpcMetadata, so only scanner probes keep the label.
    spanProcessors: [
      new FetchSpanNameProcessor(),
      new BatchSpanProcessor({ exporter: new OTLPTraceExporter() }),
    ],
  });

  registerTracerProvider(provider);
  registerInstrumentations({
    tracerProvider: provider,
    instrumentations: await instrumentations(),
  });

  // stderr, never stdout: stdout is the JSON-RPC channel of a stdio MCP server, and
  // a plain write avoids building the log singleton before the service loaded its env.
  process.stderr.write(
    `otel: tracing enabled - service ${config.serviceName} -> ${config.endpoint}` +
      (config.serviceVersion ? ` (version ${config.serviceVersion})` : '') +
      '\n'
  );

  registerShutdownFlush(provider);
}

// Flush in-flight spans on rollout, then hand the signal back to Node's default
// handling so the exit code stays exactly what it was before instrumentation.
function registerShutdownFlush(provider: TracerProvider): void {
  const FLUSH_TIMEOUT_MS = 2000;
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      const timeout = new Promise<void>((resolve) => {
        setTimeout(resolve, FLUSH_TIMEOUT_MS).unref();
      });
      void Promise.race([provider.shutdown().catch(() => undefined), timeout]).finally(() => {
        process.kill(process.pid, signal);
      });
    });
  }
}
