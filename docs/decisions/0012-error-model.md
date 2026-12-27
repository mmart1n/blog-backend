# 0012: Error model (problem+json)

Status: accepted

## Context
CLAUDE.md fixes the format: errors are RFC 9457 `application/problem+json` with stable error codes, and the FE relies on it. The RFC leaves several choices open: what `type` points to, what `instance` holds, how a client tells errors apart, and where an error gets logged. Each service needs the same answers, so they are decided once.

## Decision
- **`code` is a stable string the clients branch on,** for example `ROUTE_NOT_FOUND`. It is an extension member the RFC allows. Codes are defined once, as a zod enum in `libs/contracts`, and are only ever added, never renamed or removed: a deployed FE may still check for an old one. `title` and `detail` are for people and will be translated (`Accept-Language`, EN and BG), so no client compares them.
- **`type` is a URL to the code's section in `docs/errors.md` on GitHub,** for example `.../docs/errors.md#route_not_found`. The RFC says `type` should lead to documentation. The section heading is exactly the code, and GitHub's anchor for it is the lowercased code, so the link follows from the code with no lookup table.
- **`instance` is `urn:uuid:<correlationId>`,** the same id as the `X-Request-Id` header and the `correlationId` on every log line of the request. A user who reports an error hands over the key to its logs. The `urn:uuid:` prefix makes it the URI the RFC asks for.
- **Errors are logged once.** The error middleware writes no log line of its own. For a 5xx it sets `res.err` to the original error, and pino-http attaches it, with its stack, to the single request line it writes anyway. A 4xx is the client's mistake and gets no stack.
- **One error middleware builds every response.** Code throws typed `AppError` subclasses (`libs/http`) carrying `status`, `code` and an optional `detail`. Anything else becomes a generic `500 INTERNAL_ERROR` with no `detail`, so internal messages never reach the client. A request matching no route becomes a `NotFoundError` and goes through the same middleware.

## Consequences
- Every new code needs a title (the `Record<ErrorCode, string>` type fails the build otherwise) and a section in `docs/errors.md` (by convention; review checks it).
- `type` links point at `main`, so a code added in `development` has a broken link until the next release. Acceptable for a demo; the code itself works at once.
- With no own log line in the error middleware, a service must register pino-http (`requestLogger`) to see its errors at all. Every HTTP service does, first thing after the correlation middleware.
- Moving `docs/errors.md` or renaming the repo breaks every `type` in old responses and logs. `ERROR_DOCS_URL` in `libs/contracts` is the one place to change.

## Alternatives considered
- **`type: "about:blank"`** (the RFC default): valid, but tells the developer nothing. The docs link costs one markdown page.
- **`type` as the only identifier, no `code`:** a URL is awkward to branch on and changes if the docs move. A short code is stable and readable in logs.
- **`instance` as the request path:** the path is already known to the client; the correlation id is what support needs.
- **Logging in the error middleware as well:** two lines per failed request, one without the response status and time. Easy to grep wrongly and twice the log volume.
