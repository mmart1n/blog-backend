import type { Server } from 'node:http';

// How long the server waits for a client, in milliseconds. `docs/node-runtime.md` has the full
// story. Constants, not environment variables: the first one only makes sense next to nginx's
// setting, and the other two are the same in every environment.

// How long an idle connection stays open between two requests, so the next one can reuse it.
// nginx keeps its idle connections to us for 60s, so ours must last longer. With Node's default
// of 5s, Node could close a connection at the very moment nginx sends a request into it, and the
// user would get a random 502.
const KEEP_ALIVE_TIMEOUT_MS = 65_000;

// How long a client may take to send the headers of a request. It stops Slowloris: an attacker
// opens thousands of connections and sends headers one byte at a time, until the server has no
// room left for real users. A normal client sends its headers in well under a second.
const HEADERS_TIMEOUT_MS = 10_000;

// How long a client may take to send the whole request, headers and body. It stops the same
// attack done with a slow body. It does not limit how long our own code takes to answer.
// Never below HEADERS_TIMEOUT_MS: the headers are part of the request.
const REQUEST_TIMEOUT_MS = 30_000;

/** Sets the timeouts every service uses on its HTTP server. */
export function setServerTimeouts(server: Server): void {
  // Set on a server that already exists, because Express's `listen()` creates it for us and gives
  // us no place to pass options.
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.requestTimeout = REQUEST_TIMEOUT_MS;
}
