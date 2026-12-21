import { createServer } from 'node:http';
import { setServerTimeouts } from './server-timeouts.ts';

// These tests check the rules behind the numbers, not the exact numbers. Changing 65s to 70s is
// fine and they still pass; 50s would bring a bug back, and they fail.

// How long nginx keeps an idle connection to the gateway: `keepalive_timeout` in
// `docker/nginx/templates/upstreams.conf.template`. Change it there, and change it here too.
const NGINX_KEEP_ALIVE_MS = 60_000;

// Each test builds its own server, so no test can change something another one relies on.
// The server never starts listening, so there is nothing to close after a test.
function buildServer() {
  const server = createServer();
  setServerTimeouts(server);
  return server;
}

describe('setServerTimeouts', () => {
  // If Node closed an idle connection before nginx did, nginx could send a request into a closing
  // connection, and the user would get a random 502.
  it('keeps idle connections open longer than nginx does', () => {
    expect(buildServer().keepAliveTimeout).toBeGreaterThan(NGINX_KEEP_ALIVE_MS);
  });

  // The defence against clients that send their request very slowly to hold connections open.
  it.each([
    { name: 'headersTimeout', nodeDefault: 60_000 },
    { name: 'requestTimeout', nodeDefault: 300_000 },
  ] as const)('sets a stricter $name than Node', ({ name, nodeDefault }) => {
    const timeout = buildServer()[name];

    expect(timeout).toBeLessThan(nodeDefault);
    // 0 is also "less than", but in Node it means "no limit": the defence would be off.
    expect(timeout).toBeGreaterThan(0);
  });

  // Headers are part of the request, so a longer limit for them makes no sense. Node checks this
  // only for options given to `createServer()`, not for properties set later, as we do.
  it('gives the headers no more time than the whole request', () => {
    const server = buildServer();

    expect(server.headersTimeout).toBeLessThanOrEqual(server.requestTimeout);
  });
});
