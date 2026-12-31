# 0006: Security policy

Status: accepted

## Context
The repository is public and the demo will be reachable from the internet, with open sign-up, comments, uploads and paid-per-use translation behind it. The security rules in CLAUDE.md name the categories (CSRF, SSRF, SQLi, XSS, uploads, rate limiting). This ADR turns them into concrete rules, each tied to the milestone that implements it. The service map is in ADR 0005.

## Decision

### Sessions and CSRF (M5)
- Cookies are `__Host-sid` (HttpOnly) and `__Host-csrf` (readable), both `Secure`, `Path=/`, no `Domain`, `SameSite=Lax`. Chrome also accepts them on plain `http://localhost`, but other browsers may not. Locally we therefore always use `https://localhost`.
- Login issues a new session id and CSRF value. A session id from before login is never reused.
- Every state-changing request, including login, register and password reset, must carry an `Origin` (or `Sec-Fetch-Site`) that matches the allowlist. This covers login CSRF, where the cookie check cannot apply because there is no session yet. Authenticated writes also need the matching `X-CSRF-Token`.
- The session store keeps a set of session ids per user, used for "log out everywhere", password change and account deletion (ADR 0005).
- Deleting an account needs the password again.
- Register, login and forgot-password answer the same way whether or not an account exists.

### Authorization (M5 onwards)
- The gateway checks the role. The owning service re-checks the role and also ownership: a user may edit or delete a comment only if they wrote it.
- Every endpoint gets a test for each role, and for owner and non-owner where ownership applies.

### Input validation (M4)
- Every request body, query and path parameter is parsed with a zod schema in strict mode, so unknown fields such as `role` or `authorId` are rejected rather than passed on.
- Request bodies are never spread into Prisma calls.
- JSON body size is capped.
- Opaque cursors are validated after decoding.

### Content and XSS (M7, M9, M12)
- Post bodies are HTML from a rich-text editor. `blog` sanitizes them on write with an allowlist (library chosen in M7): no `script`, `style`, `iframe`, inline event handlers or `style` attributes. Links are limited to `http`, `https` and `mailto` and get `rel="noopener noreferrer"`. Images inside the body are not allowed, because each post has exactly one cover image.
- Comments are plain text.
- Translated text is untrusted: translated post HTML passes through the same sanitizer before it is stored or returned.
- The 301 target for an old slug is always a relative path, never an absolute URL.

### Uploads (M8)
- Cover images are uploaded straight to S3 with a presigned POST whose policy sets `content-length-range` and the content type.
- The image Lambda checks magic bytes (JPEG, PNG, WebP only, no SVG), caps the input pixel count to reject decompression bombs, and strips metadata such as GPS location.

### Queries and outbound calls
- SQL goes through Prisma only. Raw unsafe queries are blocked by an ESLint rule (M6, in the PR that installs Prisma: the unsafe methods differ between Prisma 7 and 8, and a rule with the wrong names would protect nothing).
- DynamoDB queries use expression attribute values only (M12).
- OpenSearch queries use `match` or `multi_match` with the user's text as a value, never `query_string` (M10).
- Outbound HTTP goes only to allowlisted hosts from config. No user-supplied URL is ever fetched (M4).

### Rate limiting (M4, M5)
Limits are stored in Redis. The client IP is taken from `X-Forwarded-For` only for the exact number of trusted proxy hops, set in config (`trust proxy`), so the header cannot be spoofed to get a fresh limit. How the gateway implements this is in ADR 0018.

| Scope | Key | Starting limit |
|---|---|---|
| Login, register, confirm (one count each) | IP, and the target email | 5 per 15 min |
| Resend code, forgot password, reset password (one count each) | IP, and the target email | 3 per hour |
| New (uncached) translation | user | 20 per hour |
| Create or edit comment | user | 10 per min |
| Upload presign | admin | 20 per hour |
| Search | IP | 30 per min |
| Everything else | user, or IP when anonymous | 300 per min |

- A limited request gets `429` as `problem+json` with `Retry-After`.
- If Redis is unavailable, auth endpoints and new translations fail closed (refused), and everything else fails open (allowed, with a logged warning).
- WebSocket (M13): `Origin` and session checked on the handshake, at most 3 connections per user, no client-to-server messages, a payload size cap, and ping/pong to drop dead connections.

### Secrets in logs and errors (M4)
- pino redacts cookies, `Authorization`, passwords, tokens and confirmation or reset codes.
- Sentry runs with `sendDefaultPii: false` and a `beforeSend` scrubber.
- A test proves that none of these reach a log line or a Sentry event.
- Clients never get stack traces.

### Headers and API docs (M4, M7)
- `helmet` defaults on every response.
- Swagger UI is disabled by config in prod, and a test asserts that it is.

### Containers and supply chain
- Images run as a non-root user and use base images pinned by digest (M3).
- Trivy scans every built image in CI (M3).
- Dependabot also updates the `docker` ecosystem (M3).
- An OWASP ZAP baseline scan runs in CI against the compose stack (M14).
- CodeQL, Dependabot alerts, secret scanning and push protection stay on (ADR 0002, ADR 0004).
- `SECURITY.md` points reporters to GitHub private vulnerability reporting, so no personal email is published.

## Consequences
- The plan for each milestone includes its rows above, and its PRs include the matching tests.
- ZAP and Trivy add CI time but no cost.
- Limits are starting values. The default limit can be tuned with an environment variable (`RATE_LIMIT_DEFAULT_PER_MINUTE`), the auth limits only in code (ADR 0018).

## Not done, on purpose
- **mTLS between services:** network policies (M15) plus forwarded and verified access tokens are enough here.
- **AWS WAF:** costs money and duplicates the rate limits.
- **A hand-written login lockout:** the per-email login limit covers brute force, and Cognito throttles on its side.
