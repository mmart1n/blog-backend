# blog-backend

Backend Nx monorepo for a public demo blog. It exists to show production-grade practice, so favour clarity and standard patterns over cleverness and feature count. The FE (Angular SSR, Nx) and infra (Terraform) live in separate repos.

Status: M1 done (Nx skeleton, `libs/config`, gateway skeleton, Floci spike in ADR 0003). M2 done (CI, ADR 0004). M3 done (compose with two start modes, nginx HTTPS edge proxy, gateway image, Trivy; ADR 0008, 0009, 0010). M4 done (shared foundations: errors, validation, edge security, rate limiting, Node runtime, observability, resilience, safe fetch; ADR 0012 to 0023). In progress: M5, auth (done: local Cognito, ADR 0025; auth rate limits, ADR 0018; register, confirm and resend code, ADR 0026; session store, ADR 0027; login and logout, ADR 0028; session check on every request, ADR 0029; an expired access token is not refreshed yet).

## Product scope (do not expand without asking)
The goal is to show each production technology once, with the bare minimum of features (ADR 0005).
- Admin creates/edits/deletes posts (HTML from a rich-text editor), each with exactly one cover image.
- Registered users read posts and write comments; they edit and delete their own, and the admin deletes any. Comments pass a word-list moderation check. Anonymous users read only.
- Users can change or reset their password, log out everywhere and delete their account (their comments stay, shown as "Deleted user").
- Search over posts. Live comment notifications over WebSockets. Scheduled jobs purge unconfirmed accounts and old outbox rows.
- Posts and comments can be translated on demand into any language, cached in the DB. UI languages: EN and BG.
- The admin sees a dashboard with statistics: comments per day, new users per day and the most discussed posts (`docs/plan.md`).
- The admin can flip runtime feature flags (`translations.create`, `comments.write`) without a redeploy (`docs/plan.md`).

## Stack
TypeScript, Express, Nx, npm, Vitest, pino (logs), OpenTelemetry + Jaeger (traces), Sentry (errors, hosted free plan), Prisma + PostgreSQL, DynamoDB (translations), Redis (ElastiCache in prod), OpenSearch, SNS + SQS, Cognito, gRPC, WebSockets (`ws`), LibreTranslate, SES (Mailpit locally), S3 + CloudFront. Local AWS emulation: Floci 2.7.0 plus Mailpit (see ADR 0003, and ADR 0025 for Cognito). AWS region `eu-central-1`, set via `AWS_REGION`; `us-east-1` only where AWS forces it. No GraphQL, no Kafka.

## Architecture
Services (Express), each in `apps/<name>` (ADR 0005):

| Service       | Responsibility                                          | Store                    |
|---------------|---------------------------------------------------------|--------------------------|
| gateway       | single REST entry, auth/session, CSRF, rate limits, routing, Swagger | Redis (sessions, rate limits, cache) |
| users         | profiles, `locale`, batch name lookup, account deletion (gRPC server) | PostgreSQL (Prisma)      |
| blog          | posts, slugs, SEO, cover presign, comments, search queries, translations (gRPC server) | PostgreSQL (Prisma), DynamoDB (translations), OpenSearch (read) |
| notifications | WebSocket fan-out of comment events                     | Redis pub/sub            |
| worker        | SQS consumers (search indexing, email, Cognito user deletion), scheduled jobs with a Redis lock | OpenSearch (write) |

Lambda, in `apps/lambda-image-processor`: S3 upload to WebP variants.

Shared code in `libs/`: `contracts` (event schemas, DTOs, pagination types), `proto` (gRPC), `observability` (pino, OpenTelemetry, Sentry, correlation id), `resilience` (`createProtectedDependency`: deadline, retry with backoff and jitter, circuit breaker and a timeout per try around every call to one dependency; created once at startup, retries only calls marked `idempotent`; ADR 0022), `redis` (the shared node-redis client factory: unconnected, logs instead of throwing, fails fast while offline), `auth`, `config` (typed env via zod, the only place `process.env` is read), `http` (shared Express pieces: `AppError`, the problem+json error middleware, the 404 handler, `Accept-Language` negotiation, `parseRequest` for zod validation, `toPageResponse` and the cursor helpers, the CSRF `Origin` check, `createSafeFetch` for outbound HTTP, server timeouts and graceful shutdown), `integration-test-helpers` (Testcontainers helpers shared by the `*.integration.spec.ts` files, which stay beside their code; test-only, tagged `type:testing`, imports none of our libs). A helper for one lib's unit tests that needs no Docker stays in that lib's own `testing` entry point (`@blog/observability/testing`).

Communication rules:
- Client to gateway: REST only, under `/api/v1`. FE and API share one origin: the proxy serves Angular at `/` and forwards `/api/*` to the gateway unchanged. Probes (`/health/live`, `/health/ready`) stay outside `/api`. CORS allowlist from config, empty by default.
- Service to service, sync: gRPC (gateway to `users` and `blog`, `blog` to `users`). Every outbound call has a timeout, retry policy and circuit breaker. The gateway forwards the access token in gRPC metadata, and services verify it against the Cognito JWKS.
- Service to service, async: events on SNS/SQS with schemas in `libs/contracts`, envelope `{id, type, version, occurredAt, correlationId, data}`. Consumers are idempotent (dedupe by `id`) and ignore unknown fields; queues have DLQs. Publishing from a DB write goes through a transactional outbox.
- IDs are UUIDv7 everywhere.
- Server to client push: WebSocket, notifications service only.
- A service never reads another service's database.

Parity: the same containers and env var names run locally and in prod; only endpoints and secrets differ. For now everything runs locally, with no cloud spend. Where the demo is hosted is decided at the start of M14; the public base URL is an env var until then. AWS stays the deploy-ready target (via Terraform, deferred). Two AWS environments only: `dev` and `prod`.

## API conventions (the FE relies on these)
- Errors are RFC 9457 `problem+json` with stable error codes (ADR 0012, codes listed in `docs/errors.md`).
- Posts use page pagination: `{data, meta:{page,pageSize,totalItems,totalPages}}`. Comments use opaque cursors: `{data, meta:{nextCursor,hasMore}}`.
- Post responses include `slug` and an `seo` block (title, description, canonicalUrl, ogImage, locale, alternates). There is a sitemap data endpoint. Old slugs resolve to the current one so the SSR server can 301 (relative path only).
- Comments carry `editedAt` and `author` (`null` when the account was deleted).
- Translations: `GET /api/v1/posts/{id}/translations/{lang}` and the same for comments. Cache key includes a hash of the source text. Anyone reads cached translations; only logged-in users trigger new ones.
- `Accept-Language` (en, bg; anything else falls back to en) localizes errors. Emails use the `locale` stored on the profile.
- `openapi.json` is generated from the zod schemas and published as a CI artifact. Swagger UI is on locally and in dev only, never in prod. `npm run token:admin` / `token:user` print a Cognito JWT for its Authorize button.

## Auth
- Gateway talks to Cognito server-side. Tokens stay in a Redis session and never reach the browser. `apps/gateway/src/auth/cognito.ts` is the only file that knows Cognito's error names; the rest sees our own errors.
- Registration (ADR 0026): `POST /api/v1/auth/register` (202), `/confirm` (204) and `/resend-code` (202), all without a body. No answer may show whether an email is registered: a taken email gets the same 202, and every refused code is `400 AUTH_CODE_INVALID`. Cognito down: `503 AUTH_UNAVAILABLE`. Calls to Cognito are never retried. The password rules exist twice, in `auth.schemas.ts` and in the user pool, and ours must never be looser.
- Login (ADR 0028): `POST /api/v1/auth/login` with `email`, `password` and `rememberMe` answers 200 `{ user: { id, email, givenName, familyName, role } }` and sets both cookies. Every refused login is the same `401 AUTH_CREDENTIALS_INVALID`; the real reason is only in the log, without the email. The gateway reads the ID token without checking its signature, which is safe only because it comes straight from Cognito. A token from a request must be verified.
- Logout (ADR 0028): `POST /api/v1/auth/logout` answers 204, also without a session. The order is fixed: delete the session, cancel the refresh token (a failure is only a `warn`), clear the cookies. Redis down: `503`, and the cookies stay. It needs only `__Host-sid`, no CSRF value, and is protected by the `Origin` check. The FE deletes `__Host-csrf` before it sends the logout, and shows "logged out" whatever the answer is.
- Two cookies: HttpOnly `__Host-sid` (opaque session id) and readable `__Host-csrf` (random value, also sent as `X-CSRF-Token` on writes). Both are re-issued with new values on login.
- Session check (ADR 0029), in `app.ts`: `loadSession` runs before the default rate limit and only writes `req.sessionCheck` (`anonymous`, `active`, `broken`, `unknown`); `enforceSession` acts on it. Every new route goes below `enforceSession`; only health, register, confirm, resend code, login, logout and password reset stand above it, because they must work with old cookies.
- Valid only if both cookies exist and match the session. If either is missing or mismatched, end the session, clear both and return `401 AUTH_SESSION_INVALIDATED`, also on a read that needs no login. This also makes offline logout work: the FE deletes `csrf`, and the next request finishes the logout (session and refresh token). A wrong or missing `X-CSRF-Token` on a write is `403 CSRF_TOKEN_INVALID`, and the session stays. Redis down: reads go on, writes get `503`, and the cookies stay.
- A route that needs a login uses `requireSession` (`401 AUTH_REQUIRED`) or `requireRole('admin')` (also `403 AUTH_ROLE_REQUIRED`), never both. Both answer `503` while Redis is down. A route for everyone uses neither.
- `GET /api/v1/auth/user-info` answers 200 with the user as in the login answer, or `{ user: null }`, and is never cached. `POST /api/v1/auth/heartbeat` answers 204; the FE calls it once an hour while the user is active.
- Login has a "remember me" checkbox. Without it: 24h idle TTL, and the cookies end with the browser (no `Max-Age`). With it: 30 days idle TTL and persistent cookies. The TTL slides: every accepted request with a session resets it in Redis. Only `user-info` and `heartbeat` also re-issue both cookies, with the same values; if every answer did, a slow one could bring the old cookies back after a logout. Absolute cap is 365 days after the login (Cognito refresh token validity).
- Session store (ADR 0027), `apps/gateway/src/session/session-store.ts`: the only code that touches session keys. `session:<SHA-256 of the session id>` holds the session as JSON, encrypted with AES-256-GCM. `user-sessions:<user id>` is the set of a user's session hashes, for log out everywhere, password change and reset, and account deletion. Extend a session only with `EXPIRE`, and write one back only with `SET ... XX`, or a request running during a logout brings it back. Redis down: `503 AUTH_UNAVAILABLE`, never "not logged in".
- What the FE must do with all this (page start, SSR, heartbeat, tabs, error codes) is in `docs/frontend-auth.md`. Keep it current in the same PR that changes an auth rule the FE sees.
- WebSocket handshake uses the same cookies and checks `Origin`.
- Roles: `admin`, `user`, anonymous. Enforce at the gateway and re-check in the owning service, including ownership (only the author edits a comment).
- Deleting an account needs the password again.

## Security rules
The full policy, with rate limits and the milestone for each rule, is ADR 0006. In short: CSRF via the cookie scheme plus an `Origin` check on every write, login included. SSRF: outbound HTTP only through `createSafeFetch` (`libs/http`, ADR 0023; plain `fetch` fails lint outside tests), never fetch a user-supplied URL, and validate, then `encodeURIComponent`, any user text in a path. SQLi: Prisma only, no raw unsafe queries (ESLint rule, comes with Prisma in M6). XSS: post HTML and translated output sanitized with an allowlist, comments plain text. Strict zod schemas reject unknown fields. Uploads: presigned POST size limit, magic bytes, pixel limit, metadata stripped. `helmet`, Redis rate limiting keyed by a correctly trusted client IP (the default limit: by user id when logged in). Logs and Sentry redact secrets. The BE sets no cookies beyond the two auth cookies (both strictly necessary, so no consent needed). Secrets never in the repo: `.env.example` is committed, `.env` is not. The repo is public, so assume everything committed is world-readable.

## Branching and CI
- Long-lived: `main` (prod) and `development` (dev). Never commit to either directly.
- Work on `feature/*`, `fix/*`, `chore/*`, branched from `development`. The branch name starts with its issue number, for example `feature/61-request-logging`.
- Every PR has an issue (form in `.github/ISSUE_TEMPLATE/task.yml`) in the current GitHub milestone, and the PR description starts with `Closes #N`. Squash commits carry the PR description, so the issue closes when the work reaches `main` at release: an open issue means "not released yet" (ADR 0011).
- Urgent production fixes go on `hotfix/*`, branched from `main`, with a PR into `main`. After it merges, back-merge with a PR from `main` into `development` (ADR 0007).
- Only `development` and `hotfix/*` may open PRs into `main`, and not from forks (`pr-source` check in CI).
- PR titles must be Conventional Commits (checked in CI).
- PR feature to development runs: ESLint, `nx affected` tests, `nx affected` integration tests (own `integration` job, Testcontainers), coverage gate (80% on new code), CodeQL, Trivy (service images and Dockerfiles; also weekly). The `trivy-image` job also starts each image once; a new required config variable of a service must be added to its list in `.github/workflows/container.yml`.
- PR development to main is the release PR. It also runs the Sonar quality gate (the Free plan only covers `main`).
- Rulesets on both long-lived branches: PR required, required checks, conversations resolved, CODEOWNERS review required. The owner is the only bypass actor, for PRs only. No collaborators are added. Fork PRs get no secrets.
- Conventional Commits. Squash-merge feature PRs. Release, hotfix and back-merge PRs use a merge commit (ADR 0004, ADR 0007).
- Every release gets a tag and a GitHub Release on its merge commit in `main`: `v0.<milestone>.0`, and `v0.<milestone>.1` and so on for a hotfix. Claude creates it with `gh release create` after the owner has merged. The versions in `package.json` are not maintained (ADR 0024).
- Merged feature branches are deleted automatically on GitHub only. Claude never deletes local branches; the owner cleans those up. Never reuse a merged branch name.

## Conventions
- Relative imports use `.ts` extensions (Node runs source directly in dev; `tsc` rewrites them on build). `erasableSyntaxOnly` is on, so no `enum` or parameter properties. No circular imports, between libs or between files of one lib (ESLint); if two files need each other, move the shared part into a third.
- TypeScript strict. No `any` without a comment explaining why.
- Service layering: `routes, controller, service, repository`. Controllers hold no business logic.
- Controllers, services and repositories are plain exported functions, not classes. Dependencies (repository, Redis client, checks) are passed as arguments or built by a small `createXxx({ deps })` factory, never module-level state. Classes only where something holds state or needs inheritance (`AppError` subclasses, circuit breaker).
- Validate every external input with zod at the edge. Never write an error text into a request schema: it would beat the translated one and be English for everyone. A rule whose zod text would not help a user (above all a `.regex`) names one of ours with `validationText('...')`; the EN and BG texts are in `libs/http/src/lib/validation/validation-texts.ts` (ADR 0013).
- Typed `AppError` subclasses, one error middleware, no stack traces to clients. Structured pino logs with trace id and correlation id.
- Prisma: one schema per service that owns SQL data. Migrations are committed and never edited once applied. Production only runs `prisma migrate deploy`, as its own step before the service starts, never inside app startup.
- Migrations must work with the previous release still running (expand, then contract): add the new column or table first, switch the code over in a later release, and remove the old one only after that.
- Every service shuts down gracefully on `SIGTERM` and exits on unhandled errors. Its `main.ts` starts error reporting right after creating the logger (`startErrorReporting` from `@blog/observability/error-reporting`, only when `SENTRY_DSN` is set), then calls `registerCrashHandlers` (`libs/observability`) with that reporter, then `setServerTimeouts` and `createShutdown` (`libs/http`), with everything it must close in `resources`, the reporter included. The app's `errorHandler` gets the reporter's `report` as `reportError`, so every 5xx is reported (ADR 0016, ADR 0021, `docs/node-runtime.md`).
- Comment generously: the owner is learning from this code. Explain why the code does what it does, name the pattern or attack it handles (for example "transactional outbox", "login CSRF"), and note what would go wrong without it. Don't narrate what each line obviously does. Tests also say in a comment what behaviour they protect.
- Tests: unit tests beside the code (`*.spec.ts`), integration tests with Testcontainers.

## Commands (fill in as milestones land)
- Start everything, restart on save: `npm run dev` (infra, then every `serve` target with `node --watch`; Ctrl+C stops the services and leaves the infra running)
- Start / stop local infra (Postgres, Redis, Floci, Mailpit, Jaeger, HTTPS proxy): `npm run infra:up` / `npm run infra:down` (needs `.env`, copy `.env.example`; the gateway will not start without its `PUBLIC_ORIGIN`, and neither the gateway nor compose without the Cognito values and `SESSION_ENCRYPTION_KEY`, for which you make your own value with `openssl rand -base64 32`; without `AWS_ENDPOINT_URL`, `nx serve` would call the real AWS instead of Floci). Wipe data: `docker compose down --volumes` (Postgres and Cognito; how to wipe only one is at the top of `compose.yaml`)
- Local Cognito: Floci creates the user pool and an admin at the first start (`docker/floci/ready.d/01-cognito.sh`, ADR 0025). Admin login: `LOCAL_ADMIN_EMAIL` and `LOCAL_ADMIN_PASSWORD` in `.env`. Registered users survive a restart. A change in the script, or of these values, only counts after wiping the `blog_floci-data` volume
- Read the emails (sign-up and password reset codes): Mailpit at http://localhost:8025. Nothing is ever delivered, so any address works
- Try the API in a real browser: https://localhost/dev/, a plain HTML page (`tools/test-page/index.html`, served by the local proxy, `docker/nginx/routes/dev.conf`; in no service image). It needs the gateway running. A new endpoint for the browser gets its button there in the same PR. If a rate limit blocks you: `docker compose exec redis sh -c 'redis-cli --scan --pattern "rl:*" | xargs redis-cli DEL'`
- See how a frontend uses the login: https://localhost/dev/app/, the demo app (`tools/test-page/app/`, plain JavaScript, no packages and no build, EN and BG). Same proxy and same needs as the test page. Change password (M5 PR 9) and reset password (M5 PR 10) get their page there together with their endpoint. Its posts are placeholders until M7, and its search filters only these until M10
- Local HTTPS certificate for `https://localhost` (once, needs mkcert): `npm run certs`
- Run one service on save: `npx nx serve <name>` (Node 24 native TypeScript, loads `.env` if present; start infra first)
- Debug a service: VS Code Run and Debug panel, "Debug gateway", F5 (`.vscode/launch.json`; breakpoints work in `.ts` files, apps and libs)
- See traces: Jaeger UI at http://localhost:16686 (started by `infra:up`). Tracing is on when `OTEL_EXPORTER_OTLP_ENDPOINT` is set (`.env.example` sets it). Find one request with Search, Tags `blog.correlation_id=<its X-Request-Id>` (ADR 0019). A trace appears 1 to 6 s after the request. Jaeger keeps every 5xx, every trace over 500 ms and `TRACE_SAMPLE_PERCENT` of the rest: 100 with `npm run dev`, 10 with `npm run stack` (tail sampling, `docker/jaeger/config.yaml`, ADR 0020). After editing that file: `docker compose restart jaeger`
- See errors: Sentry (sentry.io, EU region, the owner's account), on only when `SENTRY_DSN` is set in `.env` (from the Sentry project's Client Keys; never commit it). Every 5xx and every crash is reported, never a 4xx; find one request's error by the tag `correlationId=<its X-Request-Id>` (ADR 0021). Tests and CI run without a DSN
- Test affected / all: `npm run test:affected` / `npm test` (unit tests only, no Docker needed)
- Integration tests against real services in Docker (Testcontainers; needs Docker running): `npm run test:integration`, or one project with `npx nx test-integration <name>` (`redis`, `gateway`, `observability`, `resilience`; the last one needs no Docker). Files end in `.integration.spec.ts` and run with the project's `vitest.integration.config.mts` (`test-integration` target)
- Lint: `npm run lint` (format check: `npm run format:check`)
- Coverage: `npm run coverage`. CI fails a PR if under 80% of its changed lines are covered (`diff-cover`; settings in `vitest.shared.mts`).
- Migration create / apply: `TBD`
- Seed demo data: `TBD (M7)`
- Generate proto / OpenAPI: `TBD`
- Typecheck / build one project: `npx nx typecheck <name>` / `npx nx build <name>`
- Build image for one service: `npm run image:<name>` (for example `image:gateway`; Dockerfile in `apps/<name>/`, ADR 0010)
- Prod-like mode, every service from its image: `npm run stack` (stop with `npm run infra:down`). It points the proxy at the gateway container; before `npx nx serve` afterwards, run `npm run infra:up` to point it back at your machine. Otherwise `https://localhost` still reaches the container's old code, or answers 502 once that container is stopped (`npm run dev` runs `infra:up` itself)

## Milestones
M0 repo hygiene and rulesets, M1 skeleton and Floci spike, M2 CI, M3 compose + HTTPS + one-command start, M4 shared foundations, M5 auth, M6 users and gRPC, M7 posts, M8 cover image + CDN, M9 comments, M10 outbox + worker + search, M11 email + account deletion + scheduled jobs + admin dashboard, M12 translation, M13 WebSockets, M14 hardening (decide hosting first), M15 Kubernetes on `kind`, M16 deploy (deferred). Details in `docs/plan.md`. Add infra to compose only when its milestone needs it.

## How Claude should work here
- Plan first for anything beyond one file. Wait for approval on structural changes.
- One milestone item is one small PR on its own branch. Do not bundle.
- Before starting a PR's work, Claude opens its issue with `gh issue create` (Context, Scope, Out of scope, Done when) in the current milestone, after the owner approved the plan. This is a standing permission for issues only.
- Claude pushes branches only when asked. When a PR's work is done and checked, Claude asks whether to open the PR, and opens it (`gh pr create`) only after the owner says yes. Title in Conventional Commits; body follows the PR template (`Closes #N`, Summary, How it was tested). The owner reviews and merges: Claude never merges. Never touch `main` or `development` directly.
- Do not commit unless asked.
- Never add a dependency, service, queue or AWS resource outside the current milestone without asking. Budget is tight, so state the cost of anything that adds an AWS resource.
- Keep this file and the Commands section current in the same PR that changes them.
- A PR that introduces a technology also adds its entry to `docs/technologies.md`: what it does, the gap it fills next to the other tools, and where it is used.
- A PR that changes an app's startup, request path or shutdown also updates `docs/lifecycle/<app>.md`: short tables in execution order, describing only the current code, never how it got there.
- Run lint and affected tests before saying work is done. Report failures as they are.
- Do not delete or overwrite files, volumes or migrations without showing the target first.
- Prefer the simplest thing that is still production-grade, and say so when something is over-engineered.
- Record each decision as a short ADR in `docs/decisions/NNNN-title.md`.
