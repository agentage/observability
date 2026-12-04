import { resolveTracingConfig } from './internal/config.js';
import { samplerFromEnv } from './internal/sampler.js';

// Same instrumentation.ts file exports both hooks, so it ships from this subpath too.
export {
  onRequestError,
  type NextErrorContext,
  type NextErrorRequest,
  type NextRequestErrorHandler,
} from './internal/patch/error-emitters.js';

// The client-error collector as an App Router route - three apps hand-rolled it.
export {
  collectorRoute,
  type CollectorRateLimit,
  type CollectorRouteHandler,
  type CollectorRouteOptions,
} from './internal/patch/collector-route.js';

/**
 * Next.js entry: re-export from `instrumentation.ts` -
 * `export { register } from '@agentage/observability/next';`
 * The Node runtime uses the same SDK, exporter and span processors as the
 * bootstrap; endpoint, headers and sampler come from the same OTEL_* env, and
 * the same unset-env rule keeps it fully inert.
 */
export async function register(): Promise<void> {
  const config = resolveTracingConfig(process.env);
  if (!config || process.env.NEXT_RUNTIME === 'edge') return;
  const { startTracing } = await import('./internal/tracer.js');
  await startTracing(config, samplerFromEnv(process.env));
}
