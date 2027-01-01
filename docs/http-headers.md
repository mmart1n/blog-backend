# HTTP headers

The headers this project uses, plus the ones every backend developer should know. Each has a short description and its possible values. The longer "why" lives in [technologies.md](technologies.md) and the [ADRs](decisions/).

**Status** column:
- **Used**: sent or read by the gateway or nginx today.
- **M5, M7, ...**: planned for that milestone.
- **Know**: not used here, but worth knowing.

**Basics**
- Header names are case-insensitive: `Content-Type` and `content-type` are the same. Node gives them to you in lowercase (`req.headers['content-type']`).
- A **request** header is written by the client, so it can contain anything. Never trust one without a check.
- New headers of your own do not need an `X-` prefix (that convention was dropped in RFC 6648). Older names such as `X-Request-Id` keep it.
- To see them: `curl -i https://localhost/api/v1/health`, or the Network tab in the browser's dev tools.

## Body and content

| Header | Direction | What it does | Possible values | Status |
|---|---|---|---|---|
| `Content-Type` | both | The format of the body. `express.json()` only parses a body sent as `application/json`. | `application/json`, `application/problem+json` (our errors), `text/html; charset=utf-8`, `multipart/form-data; boundary=...` (file uploads), `application/x-www-form-urlencoded` (HTML forms) | Used |
| `Content-Length` | both | Body size in bytes. Over our 100 KB JSON limit, the gateway answers `413`. | a number: `214` | Used |
| `Transfer-Encoding` | both | Sends the body in pieces when its size is not known in advance. Replaces `Content-Length` (HTTP/1.1 only). | `chunked` | Know |
| `Accept` | request | The formats the client wants back. | `application/json`, `text/html`, `*/*`, with weights: `text/html, */*;q=0.8` | Know |
| `Accept-Encoding` | request | The compression the client understands. | `gzip`, `br` (Brotli), `zstd`, `identity` (none) | Know |
| `Content-Encoding` | response | The compression that was applied to the body. | `gzip`, `br`, `zstd` | Know |
| `Content-Disposition` | response | Show the body in the browser, or download it as a file. | `inline`, `attachment; filename="report.pdf"` | Know |

## Language

| Header | Direction | What it does | Possible values | Status |
|---|---|---|---|---|
| `Accept-Language` | request | The languages the client reads, with weights. Decides the language of our error titles. | `bg`, `en`, `bg-BG, bg;q=0.9, en;q=0.8`, `*`. We support `en` and `bg`; anything else gets `en`. | Used |
| `Content-Language` | response | The language the response is actually in. Sent on errors. | `en`, `bg` | Used |

## Caching

| Header | Direction | What it does | Possible values | Status |
|---|---|---|---|---|
| `Cache-Control` | mostly response | Who may cache the response, and for how long. | `no-store` (never keep it, for private data), `no-cache` (keep it, but ask the server before each use), `private` (browser only), `public` (CDN too), `max-age=60` (seconds), `s-maxage=300` (seconds, shared caches only), `stale-while-revalidate=30`, `immutable` | Used (`no-store` on `user-info`), more in M7 |
| `ETag` | response | A fingerprint of the body. Express adds it by itself. | `"abc123"` (strong: identical bytes), `W/"abc123"` (weak: same meaning) | Used, tuned in M7 |
| `If-None-Match` | request | "I already have this version." If it still matches, the server answers `304 Not Modified` with no body. | an `ETag` value, or `*` | Used (Express handles it) |
| `Last-Modified` / `If-Modified-Since` | response / request | The same idea with a date instead of a fingerprint. Less precise (whole seconds). | `Mon, 21 Dec 2026 11:12:37 GMT` | Know |
| `If-Match` | request | "Change it only if it is still this version." Otherwise `412 Precondition Failed`. Stops two editors overwriting each other (optimistic locking). | an `ETag` value, or `*` | Know |
| `Vary` | response | The request headers that changed the answer, so a cache keeps one copy for each. Add to it with `res.vary()`; `res.set()` would erase what others put there. | `Accept-Language`, `Origin`, `Accept-Encoding`, a list, or `*` (treat as uncacheable) | Used |
| `Age` | response | How many seconds the response has been in a shared cache. | a number: `42` | Know |

`no-cache` does not mean "do not cache". That is `no-store`.

## Security (set by `helmet`)

All of these are response headers. The gateway sends every one marked "Used" on each response, errors included.

| Header | What it does | Possible values (ours first) | Status |
|---|---|---|---|
| `Strict-Transport-Security` (HSTS) | The browser uses only HTTPS for this host from now on, on every port. So the gateway does not send it (it could block `http://localhost` for other projects); the production edge will. | `max-age=31536000; includeSubDomains`, optionally `; preload`. `max-age=0` removes it. | M14 (edge) |
| `Content-Security-Policy` (CSP) | Where a page may load scripts, styles and images from. The strongest second line of defence against XSS. | Directives such as `default-src 'self'; object-src 'none'; frame-ancestors 'self'`. Sources: `'self'`, `'none'`, a host, `'nonce-...'`, `'unsafe-inline'` (avoid it for scripts). | Used |
| `X-Content-Type-Options` | Stops the browser guessing the body's type, for example running uploaded text as a script. | `nosniff` (the only value) | Used |
| `X-Frame-Options` | Who may show the page in an iframe (clickjacking). Replaced by CSP's `frame-ancestors`, kept for old browsers. | `SAMEORIGIN`, `DENY` | Used |
| `Referrer-Policy` | How much of the current URL is sent in `Referer` when the user follows a link. | `no-referrer`, `same-origin`, `strict-origin-when-cross-origin` (browser default), `unsafe-url` | Used |
| `Cross-Origin-Opener-Policy` (COOP) | Cuts the link between our page and windows of other origins. | `same-origin`, `same-origin-allow-popups`, `unsafe-none` | Used |
| `Cross-Origin-Resource-Policy` (CORP) | Which sites may embed this response without CORS, for example in an `<img>`. | `same-origin`, `same-site`, `cross-origin` | Used |
| `Origin-Agent-Cluster` | Asks the browser to isolate this origin from others on the same site. | `?1` (on), `?0` (off) | Used |
| `X-DNS-Prefetch-Control` | Whether the browser may look up the hosts of links in advance. | `off`, `on` | Used |
| `X-Download-Options` | Old Internet Explorer only: do not open downloads directly. | `noopen` | Used |
| `X-Permitted-Cross-Domain-Policies` | Old Adobe Flash and Acrobat only: no cross-domain access. | `none`, `master-only`, `all` | Used |
| `X-XSS-Protection` | An old browser XSS filter that had holes of its own, so it is switched **off**. | `0`, `1; mode=block` (do not use) | Used |
| `Permissions-Policy` | Which browser features a page may use. Not set by `helmet`; it matters on HTML pages, so it belongs to the FE. | `camera=(), geolocation=()` (nobody), `(self)`, `*` | Know |

Two headers are **removed** or shortened, because they tell attackers what we run: `X-Powered-By: Express` (removed by `helmet`), and the version in nginx's `Server` header (`server_tokens off`).

## Who is asking: origin and CORS

An **origin** is scheme + host + port: `https://localhost`. No path and no trailing slash.

| Header | Direction | What it does | Possible values | Status |
|---|---|---|---|---|
| `Origin` | request | Which site's page made the request. Written by the browser; a page cannot change it. Our CSRF check: a write needs an allowed one, otherwise `403 ORIGIN_NOT_ALLOWED`. | `https://localhost`, `null` (for example a sandboxed iframe) | Used |
| `Access-Control-Request-Method` | request (preflight) | The browser asks before the real request: "may I send this method?" | `PUT`, `DELETE`, ... | Used |
| `Access-Control-Request-Headers` | request (preflight) | "May I send these headers?" | `content-type,x-csrf-token` | Used |
| `Access-Control-Allow-Origin` | response | The one site that may read this answer. | one origin, or `*` (not allowed together with cookies) | Used |
| `Access-Control-Allow-Credentials` | response | The site may send cookies and read the answer. | `true` (the only value) | Used |
| `Access-Control-Allow-Methods` | response (preflight) | The methods the site may use. | `GET,HEAD,PUT,PATCH,POST,DELETE` | Used |
| `Access-Control-Allow-Headers` | response (preflight) | The request headers the site may send. | `Content-Type,Accept-Language,X-CSRF-Token` | Used |
| `Access-Control-Expose-Headers` | response | The extra response headers the site's code may read. | `X-Request-Id, Retry-After, RateLimit, RateLimit-Policy` | Used |
| `Access-Control-Max-Age` | response (preflight) | How long the browser remembers the preflight answer. | seconds: `600` | Know |
| `Sec-Fetch-Site` | request | How the calling page relates to us. Written by the browser. We check only `Origin` ([ADR 0015](decisions/0015-edge-security-defaults.md)). | `same-origin`, `same-site`, `cross-site`, `none` (the user typed the URL) | Know |
| `Referer` | request | The page the request came from (misspelled in the original standard, and kept that way). | a URL, or only its origin | Know |

CORS decides who may **read** an answer. It does not protect against writes: that is the `Origin` check's job.

## Login and sessions

| Header | Direction | What it does | Possible values | Status |
|---|---|---|---|---|
| `Set-Cookie` | response | Stores a cookie in the browser. One header per cookie. | `name=value` plus attributes (below) | Used |
| `Cookie` | request | The browser sends the stored cookies back by itself. That automatic part is what makes CSRF possible. | `__Host-sid=...; __Host-csrf=...` | Used |
| `X-CSRF-Token` | request | Our own header: the value of the `__Host-csrf` cookie, copied by the FE on every write. Another site cannot read the cookie, so it cannot send this. Missing or wrong while logged in: `403 CSRF_TOKEN_INVALID`. Not checked on login, logout and the other auth routes that must work with old cookies ([ADR 0029](decisions/0029-session-check.md)). | the cookie's value | Used |
| `Authorization` | request | Credentials for the request. The FE never sends it, because tokens stay on the server; Swagger's Authorize button does. | `Bearer <token>`, `Basic <base64 of user:password>` (encoded, not encrypted) | M7 (Swagger) |
| `WWW-Authenticate` | response | Sent with `401`: how to log in. | `Bearer`, `Basic realm="..."` | Know |

`Set-Cookie` attributes:

| Attribute | Meaning |
|---|---|
| `HttpOnly` | JavaScript cannot read it, so an XSS bug cannot steal it |
| `Secure` | sent over HTTPS only |
| `SameSite=Strict` / `Lax` / `None` | sent from other sites: never / only when the user follows a link / always (`None` needs `Secure`) |
| `Max-Age=86400` | lifetime in seconds; `0` deletes the cookie. Without it (or `Expires`), it is a session cookie, gone when the browser closes |
| `Path=/` | the paths it is sent to |
| `Domain=example.com` | also sent to subdomains. Left out: this exact host only |
| `__Host-` at the start of the name | the browser accepts it only with `Secure`, `Path=/` and no `Domain` |

## Proxy and connection

| Header | Direction | What it does | Possible values | Status |
|---|---|---|---|---|
| `Host` | request | The host the client asked for. Required in HTTP/1.1; one server can serve many sites. | `localhost`, `example.com:8080` | Used |
| `X-Forwarded-For` | request (from the proxy) | The client's IP; each proxy appends one. Clients can fake it, so only `TRUST_PROXY_HOPS` entries are trusted. Our nginx overwrites it. | `203.0.113.7`, `203.0.113.7, 10.0.0.2` | Used |
| `X-Forwarded-Proto` | request (from the proxy) | The scheme the client used, before the proxy ended TLS. | `https`, `http` | Used |
| `X-Forwarded-Host` | request (from the proxy) | The `Host` the client asked for. | `localhost` | Used |
| `Forwarded` | request (from the proxy) | The standard version of the three above. Rarely used in practice. | `for=203.0.113.7;proto=https;host=example.com` | Know |
| `Connection` | both | Keep the TCP connection open after this response, or not. Not used in HTTP/2. | `keep-alive`, `close`, `upgrade` | Used |
| `Keep-Alive` | response | How long the server keeps an idle connection open. | `timeout=65` (seconds; Node's default is 5, see [node-runtime.md](node-runtime.md#server-timeouts)) | Used |
| `Upgrade` | request | Switch this connection to another protocol. The server agrees with `101 Switching Protocols`. | `websocket` | Used by nginx, M13 |
| `Sec-WebSocket-Key` / `Sec-WebSocket-Accept` | request / response | The WebSocket handshake. The `ws` library handles both. | random base64 / a hash of it | M13 |

## Tracing, limits and redirects

| Header | Direction | What it does | Possible values | Status |
|---|---|---|---|---|
| `X-Request-Id` | response | Our correlation id: finds every log line of the request. One sent by the client is ignored. | a UUIDv7 | Used |
| `traceparent` | request | Carries the OpenTelemetry trace from service to service (W3C standard). | `00-<trace id>-<span id>-01` (`01`: recorded, `00`: not) | M4, tracing PR |
| `Retry-After` | response | Sent with `429` or `503`: when to try again. The gateway sends it with every `429 RATE_LIMITED`; its `503 RATE_LIMIT_UNAVAILABLE` has none, because nobody knows when Redis will be back. | seconds: `42`, or a date | Used |
| `RateLimit-Policy` | response | The rule of the limit this response counts against: its name, how many requests (`q`, quota) per how many seconds (`w`). On every `/api` response. Still an IETF draft (draft-8 format here). | `"default"; q=300; w=60` | Used |
| `RateLimit` | response | The state of that limit right now: requests left (`r`), seconds until the count resets (`t`). On every `/api` response. Many APIs send the older `X-RateLimit-Limit`, `-Remaining` and `-Reset` instead; the gateway does not. | `"default"; r=297; t=42` | Used |
| `Location` | response | Where to go (`301`, `302`, `307`, `308`), or the URL of what was just created (`201`). | `/posts/new-slug`, or a full URL | Know |
| `Allow` | response | Sent with `405`: the methods this URL supports. | `GET, HEAD` | Know |
| `Idempotency-Key` | request | A client-chosen id, so a retried `POST` is not carried out twice. Common in payment APIs. | a UUID | Know |
| `User-Agent` | request | The client's browser or tool. Easy to fake, so never use it for security. | `Mozilla/5.0 ...`, `curl/8.7.1` | Know |
| `Date` | response | When the response was made. Node adds it. | `Mon, 21 Dec 2026 11:12:37 GMT` | Used |
| `Server` | response | The server software. | `nginx` (no version) | Used |

## The ones to remember

If you learn only ten: `Content-Type`, `Authorization`, `Cookie` / `Set-Cookie`, `Cache-Control`, `ETag`, `Vary`, `Origin`, `Access-Control-Allow-Origin`, `X-Forwarded-For`, `Content-Security-Policy`.
