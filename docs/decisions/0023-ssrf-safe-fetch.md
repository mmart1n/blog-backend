# 0023: Outbound HTTP only to allowed origins

Status: accepted

## Context
SSRF (server-side request forgery) means that someone gets our server to send a request to an address they chose. The server can reach what they can't, such as Redis, the other services, or in a cloud the address that hands out the machine's credentials. ADR 0006 requires that outbound HTTP goes only to allowlisted hosts from config, and that no user-supplied URL is ever fetched. Plain `fetch` does nothing to help: it calls any address, and it follows redirects, so even an allowed host could send us on to an internal one.

## Decision
- **`createSafeFetch({ allowedOrigins })` in `libs/http`** returns a `fetch` that calls only the origins on its list. It is created once, at startup, so a mistake in the list stops the start and not a user's request later. An empty list refuses every call.
- **The whole origin is compared, exactly:** scheme, host and port. A "starts with" check can be tricked: `https://api.example.com@evil.com` starts with an allowed address, but goes to `evil.com`.
- **The URL is parsed once, and `fetch` gets the parsed one.** What we checked is exactly what we call. If the check and the call each read the text themselves, they could understand it differently.
- **Every redirect is refused,** also one to an allowed origin. The APIs we call have fixed addresses, so a redirect means that something is wrong. By default `fetch` follows it and even takes custom headers along, for example an `x-api-key` (checked on Node 24).
- **The caller must pass an `AbortSignal`.** The type requires it, so the time limit can't be forgotten. The retry and the circuit breaker stay in `libs/resilience`, around the call (ADR 0022).
- **A refused call throws `OutboundOriginNotAllowedError`,** before anything is sent. The message names only the origin, because the rest of a URL may hold a secret. It must never be retried.
- **ESLint forbids plain `fetch` in production code.** Tests, `libs/integration-test-helpers` and `safe-fetch.ts` itself are the exceptions.
- **No env var for the list.** Each service builds it from the URLs it already has in its config, for example the address of LibreTranslate. A second list would have to be kept in step with the first.
- **SDKs are not covered:** Sentry, OpenTelemetry, and later the AWS SDK. They send requests themselves, and only to addresses from our config, never to one that a user gave us.

## Consequences
- Nothing uses it yet. LibreTranslate (M12) is the first certain user.
- **User text in the path is still our job.** The list protects the origin only. An id of `../admin` turns `/users/${id}` into `/admin`, another path on the allowed host. So check the value with zod first (an id must be a UUID), and use `encodeURIComponent` for free text. Encoding alone is not enough: it leaves `..` as it is, and `/users/..` becomes `/`.
- A refused call is not an `AppError`, so a route that lets it through answers 500 and is reported to Sentry. That is right: it means a bug, a missing entry in the list, or an attack.
- The ESLint rule doesn't see `request` from `node:http`, or packages such as axios. A new package shows up in the review.
- This is a check inside our own code. Code that goes around it, such as a hacked npm package, can still call any address. Only the network can stop that, for example a Kubernetes network policy (to be considered at M15).

## Alternatives considered
- **Blocking private addresses instead of listing allowed ones:** the usual choice when users may enter any URL, for example for webhooks. We never need that. It would also block our own local services, which are on private addresses, and it is easy to get around: `http://2130706433/` is `127.0.0.1`.
- **Following redirects, and checking each target:** more code, for a case that our APIs don't have.
- **Checking the IP address behind an allowed name (DNS rebinding):** whoever could change that would have to control the DNS of a service we already trust.
- **A package such as `request-filtering-agent`:** made for blocking private addresses, so for the first alternative.
- **An outbound proxy that all traffic goes through:** the strongest option, because it also stops code that goes around our check, but it is one more service to run.
