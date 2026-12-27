// SSRF (server-side request forgery): someone gets our server to send a request to an address they
// chose. Our server can reach what they can't, for example Redis or the users service, so they use
// it as a door into our network. The defence here: a call goes out only to an origin on our list.

export interface SafeFetchOptions {
  /** For example `['https://translate.example.com']`. An empty list refuses every call. */
  allowedOrigins: readonly string[];
}

// Like fetch's own options, with two changes: `redirect` can't be set, and `signal` is required.
// `fetch` itself may wait minutes for a stuck service. As a required field, the time limit can't be
// forgotten.
export type SafeFetchInit = Omit<RequestInit, 'redirect' | 'signal'> & {
  signal: AbortSignal;
};

/**
 * The call was refused before anything was sent. It means a bug, a missing entry in the list, or an
 * attack. Never retry it: the list doesn't change, so the next try is refused too.
 */
export class OutboundOriginNotAllowedError extends Error {
  constructor(origin: string) {
    // Only the origin, never the whole URL: the rest may hold a secret, such as `?api_key=...`, and
    // this text ends up in the logs.
    super(`Outbound calls to "${origin}" are not allowed`);
    this.name = 'OutboundOriginNotAllowedError';
  }
}

/**
 * A `fetch` that only calls the origins on the list. Create it once, at startup, so a mistake in the
 * list stops the start and not a user's request later.
 *
 * It has no retry and no circuit breaker. Those come from `@blog/resilience`, around it:
 *
 *   translator.execute((signal) => safeFetch(url, { signal }));
 */
export function createSafeFetch(options: SafeFetchOptions) {
  const allowedOrigins = new Set<string>();

  for (const entry of options.allowedOrigins) {
    // `.origin` below keeps only scheme, host and port. So `https://a.com/` with a slash at the end
    // works too.
    const parsed = new URL(entry);

    // Catches a forgotten `http://`. In `localhost:5000`, `new URL` reads `localhost:` as the
    // scheme, and the origin becomes the text "null". A `data:` URL has the origin "null" as well,
    // so without this check the typo would allow it.
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(
        `Invalid allowed origin "${entry}": protocol must be http: or https:`,
      );
    }

    allowedOrigins.add(parsed.origin);
  }

  return async (url: string | URL, init: SafeFetchInit): Promise<Response> => {
    const parsedUrl = new URL(url);

    // The whole origin must match exactly. "Starts with" can be tricked:
    // `https://api.example.com@evil.com` starts with an allowed address, but goes to evil.com. The
    // part before the `@` is only a user name.
    if (!allowedOrigins.has(parsedUrl.origin)) {
      throw new OutboundOriginNotAllowedError(parsedUrl.origin);
    }

    // The parsed URL, not the original text: what we checked is exactly what we call.
    return fetch(parsedUrl, {
      ...init,
      // By default `fetch` follows a redirect without asking us. An allowed host could then send us
      // on to an internal address that was never checked. It comes after `...init`, because the last
      // value wins, so no caller can override it.
      redirect: 'error',
    });
  };
}
