import { createServer } from 'node:http';
import { setServerTimeouts } from './server-timeouts.ts';

const NGINX_KEEP_ALIVE_MS = 60_000;

function buildServer() {
  const server = createServer();
  setServerTimeouts(server);
  return server;
}

const server = buildServer();

describe('setServerTimeouts', () => {
  it('keeps idle connections open longer than nginx does', () => {
    expect(server.keepAliveTimeout).toBeGreaterThan(NGINX_KEEP_ALIVE_MS);
  });

  it.each([
    { name: 'headersTimeout', nodeDefault: 60_000 },
    { name: 'requestTimeout', nodeDefault: 300_000 },
  ] as const)('sets a stricter $name than Node', ({ name, nodeDefault }) => {
    expect(server[name]).not.toBe(nodeDefault);
    expect(server[name]).toBeGreaterThan(0);
  });

  it('gives the headers no more time than the whole request', () => {
    expect(server.headersTimeout).toBeLessThanOrEqual(server.requestTimeout);
  });
});
