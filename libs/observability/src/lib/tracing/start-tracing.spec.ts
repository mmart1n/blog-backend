import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { startTracing } from './start-tracing.ts';
import { trace } from '@opentelemetry/api';

describe('startTracing', () => {
  it('sends spans to <endpoint>/v1/traces as protobuf when the SDK shuts down', async () => {
    // Protects three things at once:
    // - the URL: the exporter is given the full URL, so we build `<endpoint>/v1/traces`
    //   ourselves. The endpoint here ends in `/` and has a path (`/otlp`), like an endpoint behind
    //   a proxy. A wrong join would give `/otlp//v1/traces` or drop `/otlp`, and every span would
    //   get a 404 that nobody sees (the SDK drops failed exports without logging them).
    // - the format: protobuf (`-proto` exporter), which Jaeger and every Collector accept.
    // - the flush: the span is sent by `shutdown()`, long before the batch's 5 s timer. Without
    //   it, the spans of the last requests before every stop would be lost.
    //
    // A small HTTP server stands in for Jaeger and records what it receives. Only the URL and
    // the content type are checked; the body is protobuf, and the exporter library owns its
    // encoding.
    const received: { url?: string; type?: string }[] = [];
    const receiver = createServer((req, res) => {
      received.push({ url: req.url, type: req.headers['content-type'] });
      req.resume();
      req.on('end', () => res.end());
    });
    await new Promise<void>((resolve) =>
      receiver.listen(0, '127.0.0.1', resolve),
    );
    const { port } = receiver.address() as AddressInfo;

    // This is the only startTracing call in the file, on purpose.
    // The hooks and the global tracer can be registered only once per process,
    // and a second call would silently send its spans nowhere.
    // Vitest runs each spec file in its own process, so other files aren't affected.
    const sdk = startTracing({
      serviceName: 'test',
      endpoint: `http://127.0.0.1:${port}/otlp/`,
    });
    trace.getTracer('test').startSpan('work').end();
    await sdk.shutdown();
    receiver.close();

    expect(received).toEqual([
      { url: '/otlp/v1/traces', type: 'application/x-protobuf' },
    ]);
  });
});
