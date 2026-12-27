import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  createSafeFetch,
  OutboundOriginNotAllowedError,
} from './safe-fetch.ts';

// Real local servers, not a fake `fetch`: following a redirect happens inside `fetch`, so a fake one
// would never do it, and the redirect tests would prove nothing.
const servers: Server[] = [];

// Starts a server on a free port and remembers the path of every request it gets.
async function startServer(handler: RequestListener) {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url ?? '');
    handler(req, res);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, requests };
}

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections(); // or `close` waits for connections that fetch keeps open
    server.close();
  }
});

describe('createSafeFetch', () => {
  it('calls an origin on the list', async () => {
    const service = await startServer((_req, res) => res.end('hello'));
    const safeFetch = createSafeFetch({ allowedOrigins: [service.url] });

    const response = await safeFetch(`${service.url}/languages`, {
      signal: AbortSignal.timeout(1_000),
    });

    expect(await response.text()).toBe('hello');
    expect(service.requests).toEqual(['/languages']);
  });

  it('refuses an origin that is not on the list, without sending a request', async () => {
    const service = await startServer((_req, res) => res.end('hello'));
    const safeFetch = createSafeFetch({
      allowedOrigins: ['https://api.example.com'],
    });

    const url = `${service.url}/languages`;
    const signal = AbortSignal.timeout(1_000);

    await expect(safeFetch(url, { signal })).rejects.toThrow(
      OutboundOriginNotAllowedError,
    );
    // The error alone is not enough. If the check ran after the call, we would get the same error,
    // but the request would already have reached the forbidden server.
    expect(service.requests).toEqual([]);
  });

  it.each([
    // The first two start with the allowed address, but both go to evil.example. A "starts with"
    // check would let them through. Names ending in `.example` never exist, so even with a broken
    // check this test calls nobody's real site.
    {
      name: 'the allowed host as a user name',
      url: 'https://api.example.com@evil.example',
    },
    {
      name: 'the allowed host as a subdomain',
      url: 'https://api.example.com.evil.example',
    },
    // The right host, but not the same origin: without encryption, or another program on it.
    { name: 'another scheme', url: 'http://api.example.com' },
    { name: 'another port', url: 'https://api.example.com:8443' },
    { name: 'a data: URL', url: 'data:text/plain,hi' },
    { name: 'a file: URL', url: 'file:///etc/passwd' },
    { name: 'a blob: URL', url: 'blob:nodedata:some-id' },
  ])('refuses $name', async ({ url }) => {
    const safeFetch = createSafeFetch({
      allowedOrigins: ['https://api.example.com'],
    });

    const signal = AbortSignal.timeout(1_000);

    await expect(safeFetch(url, { signal })).rejects.toThrow(
      OutboundOriginNotAllowedError,
    );
  });

  it('refuses a redirect, and never calls its target', async () => {
    const internal = await startServer((_req, res) => res.end('secret'));
    const service = await startServer((_req, res) =>
      res.writeHead(302, { location: internal.url }).end(),
    );
    const safeFetch = createSafeFetch({
      allowedOrigins: [service.url],
    });
    const url = `${service.url}/`;
    const signal = AbortSignal.timeout(1_000);

    // `fetch` itself refuses the redirect, so it is its `TypeError` and not our own error.
    await expect(safeFetch(url, { signal })).rejects.toThrow(TypeError);
    // The call got past our list, so it was really the redirect that was refused.
    expect(service.requests).toEqual(['/']);
    // The point of the test: the internal server never got a request.
    expect(internal.requests).toEqual([]);
  });

  it('refuses a redirect even when the caller asks to follow it', async () => {
    const internal = await startServer((_req, res) => res.end('secret'));
    const service = await startServer((_req, res) =>
      res.writeHead(302, { location: internal.url }).end(),
    );
    const safeFetch = createSafeFetch({
      allowedOrigins: [service.url],
    });
    const url = `${service.url}/`;
    const signal = AbortSignal.timeout(1_000);

    await expect(
      safeFetch(url, {
        signal,
        // Fails if someone moves `redirect: 'error'` above `...init` in `createSafeFetch`: then the
        // caller's value would win.
        // @ts-expect-error `redirect` is not allowed. We get around the types on purpose.
        redirect: 'follow',
      }),
    ).rejects.toThrow(TypeError);
    expect(service.requests).toEqual(['/']);
    expect(internal.requests).toEqual([]);
  });

  it('accepts an entry with a slash at the end', async () => {
    const service = await startServer((_req, res) => res.end('hello'));
    const safeFetch = createSafeFetch({ allowedOrigins: [`${service.url}/`] });

    const response = await safeFetch(`${service.url}/languages`, {
      signal: AbortSignal.timeout(1_000),
    });

    expect(await response.text()).toBe('hello');
    expect(service.requests).toEqual(['/languages']);
  });

  it('refuses an entry without http:// or https:// at startup', () => {
    // No call is made here: creating it is enough to throw. So a typo in the config stops the start.
    expect(() =>
      createSafeFetch({ allowedOrigins: ['localhost:5000'] }),
    ).toThrow(
      'Invalid allowed origin "localhost:5000": protocol must be http: or https:',
    );
  });

  it('stops waiting when the signal fires', async () => {
    const service = await startServer(() => {
      // Never answers
    });
    const safeFetch = createSafeFetch({
      allowedOrigins: [service.url],
    });
    const url = `${service.url}/`;
    const signal = AbortSignal.timeout(50);

    // Proves that the signal really reaches `fetch`. If it got lost on the way, this call would hang.
    await expect(safeFetch(url, { signal })).rejects.toMatchObject({
      name: 'TimeoutError',
    });
  });
});
