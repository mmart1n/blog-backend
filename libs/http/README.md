# @blog/http

The shared HTTP layer of every Express service: the code that sits between the network and a service's own routes. Each service uses the same pieces in the same order, so every API behaves alike at the edges (the same error format, the same security headers, the same shutdown), and a fix here reaches all services at once.

What it provides, as M4 lands it:

- **Errors**: `AppError` and its subclasses (`NotFoundError`, ...) carry an HTTP status and a stable code. One error middleware turns any error into an RFC 9457 `application/problem+json` response, and a 404 handler covers unknown routes. Unknown errors answer `500 INTERNAL_ERROR` with no stack or internal message: those go to the log only.
- **Localized error messages** in EN and BG, picked from `Accept-Language`.
- **Validation**: a strict zod middleware for body, query and path parameters, and a JSON body size cap.
- **Security middleware**: `helmet` headers, the trusted proxy hop count, the `Origin` check on writes, and the CORS allowlist.
- **Outbound HTTP**: `createSafeFetch`, a `fetch` that only calls the origins on its list and refuses redirects (SSRF, ADR 0023).
- **Node runtime**: HTTP server timeouts, graceful shutdown and crash handlers.

The error codes and the problem response schema come from `@blog/contracts`; this library builds the responses. The correlation id on each error (`instance`) comes from `@blog/observability`.

Configuration (proxy hops, allowed origins, timeouts) is passed in by the service from `@blog/config`. This library never reads `process.env`.
