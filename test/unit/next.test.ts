import { describe, it, expect, vi, afterEach } from 'vitest';

const startTracing = vi.hoisted(() => vi.fn());
vi.mock('../../src/internal/tracer.js', () => ({ startTracing }));

import { register } from '../../src/next.js';

afterEach(() => {
  startTracing.mockClear();
  vi.unstubAllEnvs();
});

describe('next register', () => {
  it('stays inert without the OTEL env pair', async () => {
    await register();
    expect(startTracing).not.toHaveBeenCalled();
  });

  it('registers with the configured service name and Next sampler', async () => {
    vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', 'http://172.31.0.1:4318');
    vi.stubEnv('OTEL_SERVICE_NAME', 'agentage-dashboard');
    await register();
    expect(startTracing).toHaveBeenCalledOnce();
    const config = startTracing.mock.calls[0][0] as { serviceName: string };
    const sampler = startTracing.mock.calls[0][1] as { toString(): string };
    expect(config.serviceName).toBe('agentage-dashboard');
    expect(sampler.toString()).toContain('NextNoiseSampler');
  });

  it('respects OTEL_SDK_DISABLED', async () => {
    vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', 'http://172.31.0.1:4318');
    vi.stubEnv('OTEL_SERVICE_NAME', 'agentage-dashboard');
    vi.stubEnv('OTEL_SDK_DISABLED', 'true');
    await register();
    expect(startTracing).not.toHaveBeenCalled();
  });

  it('stays inert in the edge runtime', async () => {
    vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', 'http://172.31.0.1:4318');
    vi.stubEnv('OTEL_SERVICE_NAME', 'agentage-dashboard');
    vi.stubEnv('NEXT_RUNTIME', 'edge');
    await register();
    expect(startTracing).not.toHaveBeenCalled();
  });
});
