# blog-backend

Backend Nx monorepo for a public demo blog. It exists to show production-grade practice, so favour clarity and standard patterns over cleverness and feature count. The FE (Angular SSR, Nx) and infra (Terraform) live in separate repos.

Status: M1 done (Nx skeleton, `libs/config`, gateway skeleton, Floci spike in ADR 0003). M2 done (CI, ADR 0004).

## Product scope (do not expand without asking)
- Admin creates/edits/deletes posts, each with exactly one cover image.
- Registered users read posts and write comments. Anonymous users read only.
- Search over posts. Live comment notifications over WebSockets.
- Posts and comments can be translated on demand into any language, cached in the DB. UI languages: EN and BG.

## Stack
TypeScript, Express, Nx, npm, Vitest, Prisma + PostgreSQL, DynamoDB (comments, translations), Redis (ElastiCache in prod), OpenSearch, SNS + SQS, Cognito, gRPC, WebSockets (`ws`), LibreTranslate, SES (Mailpit locally), S3 + CloudFront. Local AWS emulation: Floci 2.7.0 plus Mailpit (see ADR 0003). AWS region `eu-central-1`, set via `AWS_REGION`; `us-east-1` only where AWS forces it. No GraphQL.

## Architecture
Services (Express), each in `apps/<name>`:

| Service       | Responsibility                                          | Store                    |
|---------------|---------------------------------------------------------|--------------------------|
| gateway       | single REST entry, auth/session, CSRF, routing, Swagger | Redis (sessions, rate limit, cache) |
| posts         | posts CRUD, slugs, SEO block, cover image presign       | PostgreSQL (Prisma)      |
| users         | profiles, role lookup (gRPC server)                     | PostgreSQL (Prisma)      |
| comments      | comments CRUD, cursor pagination                        | DynamoDB                 |
| translation   | on-demand translation + cache (LibreTranslate adapter)  | DynamoDB                 |
| search        | query API, index management                             | OpenSearch               |
| notifications | WebSocket fan-out of comment events                     | Redis pub/sub            |

Lambdas, in `apps/lambda-*`: `image-processor` (S3 upload to WebP variants), `search-indexer` (SQS to OpenSearch), `email-sender` (SQS to SES).

Shared code in `libs/`: `contracts` (event schemas, DTOs, pagination types), `proto` (gRPC), `observability` (pino, OpenTelemetry, Sentry, correlation id), `resilience` (circuit breaker, retry with backoff and jitter, timeouts), `auth`, `config` (typed env via zod, the only place `process.env` is read), `testing` (Testcontainers helpers).

Communication rules:
- Client to gateway: REST only, under `/v1`.
- Service to service, sync: gRPC. Every outbound call has a timeout, retry policy and circuit breaker.
- Service to service, async: events on SNS/SQS with schemas in `libs/contracts`. Consumers are idempotent, queues have DLQs. Publishing from a DB write goes through a transactional outbox.
- Server to client push: WebSocket, notifications service only.
- A service never reads another service's database.

Parity: the same containers and env var names run locally and in prod; only endpoints and secrets differ. For now everything runs locally. Prod target is AWS on EKS (ephemeral, via Terraform, deferred). Two AWS environments only: `dev` and `prod`.

## API conventions (the FE relies on these)
- Errors are RFC 9457 `problem+json` with stable error codes.
- Posts use page pagination: `{data, meta:{page,pageSize,totalItems,totalPages}}`. Comments use opaque cursors: `{data, meta:{nextCursor,hasMore}}`.
- Post responses include `slug` and an `seo` block (title, description, canonicalUrl, ogImage, locale, alternates). There is a sitemap data endpoint.
- Translations: `GET /v1/posts/{id}/translations/{lang}` and the same for comments. Cache key includes a hash of the source text.
- `Accept-Language` (en, bg) localizes errors and emails.
- `openapi.json` is generated from the zod schemas and published as a CI artifact. Swagger UI is on locally and in dev only, never in prod. `npm run token:admin` / `token:user` print a Cognito JWT for its Authorize button.

## Auth
- Gateway talks to Cognito server-side. Tokens stay in a Redis session and never reach the browser.
- Two cookies: HttpOnly `sid` (opaque session id) and readable `csrf` (random value, also sent as `X-CSRF-Token` on writes).
- Valid only if both cookies exist and match the session. If either is missing or mismatched, clear both and return `401 AUTH_SESSION_INVALIDATED`. This also makes offline logout work: the FE deletes `csrf`, and the next request kills the session.
- Idle TTL is 24h, sliding. Any authenticated request or `POST /v1/auth/heartbeat` resets it and re-issues both cookies. Absolute cap is 365 days (Cognito refresh token validity), so a daily visitor stays logged in well past 6 months.
- WebSocket handshake uses the same cookies and checks `Origin`.
- Roles: `admin`, `user`, anonymous. Enforce at the gateway and re-check in the owning service.

## Security rules
CSRF via the cookie scheme. SSRF: outbound calls only to allowlisted hosts, never fetch a user-supplied URL. SQLi: Prisma only, no raw unsafe queries (ESLint rule). XSS: sanitize output. Uploads: size and magic-byte checks. `helmet`, strict CORS with credentials, Redis rate limiting. The BE sets no cookies beyond the two auth cookies (both strictly necessary, so no consent needed). Secrets never in the repo: `.env.example` is committed, `.env` is not. The repo is public, so assume everything committed is world-readable.

## Branching and CI
- Long-lived: `main` (prod) and `development` (dev). Never commit to either directly.
- Work on `feature/*`, `fix/*`, `chore/*`, branched from `development`.
- PR titles must be Conventional Commits (checked in CI).
- PR feature to development runs: ESLint, `nx affected` tests, coverage gate (80% on new code), CodeQL.
- PR development to main is the release PR. It also runs the Sonar quality gate (the Free plan only covers `main`).
- Rulesets on both long-lived branches: PR required, required checks, conversations resolved, CODEOWNERS review required. The owner is the only bypass actor, for PRs only. No collaborators are added. Fork PRs get no secrets.
- Conventional Commits. Squash-merge feature PRs. Release PRs use a merge commit (ADR 0004).
- Merged feature branches are deleted automatically on GitHub only. Claude never deletes local branches; the owner cleans those up. Never reuse a merged branch name.

## Conventions
- Relative imports use `.ts` extensions (Node runs source directly in dev; `tsc` rewrites them on build). `erasableSyntaxOnly` is on, so no `enum` or parameter properties.
- TypeScript strict. No `any` without a comment explaining why.
- Service layering: `routes, controller, service, repository`. Controllers hold no business logic.
- Controllers, services and repositories are plain exported functions, not classes. Dependencies (repository, Redis client, checks) are passed as arguments or built by a small `createXxx({ deps })` factory, never module-level state. Classes only where something holds state or needs inheritance (`AppError` subclasses, circuit breaker).
- Validate every external input with zod at the edge.
- Typed `AppError` subclasses, one error middleware, no stack traces to clients. Structured pino logs with trace id and correlation id.
- Prisma: one schema per service that owns SQL data. Migrations are committed and never edited once applied. Production only runs `prisma migrate deploy`.
- Tests: unit tests beside the code (`*.spec.ts`), integration tests with Testcontainers.

## Commands (fill in as milestones land)
- Start everything, restart on save: `TBD (M3)`
- Run gateway on save (before M3): `npx nx serve gateway` (Node 24 native TypeScript, loads `.env` if present)
- Test affected / all: `npm run test:affected` / `npm test`
- Lint: `npm run lint` (format check: `npm run format:check`)
- Coverage: `npm run coverage`. CI fails a PR if under 80% of its changed lines are covered (`diff-cover`; settings in `vitest.shared.mts`).
- Migration create / apply: `TBD`
- Generate proto / OpenAPI: `TBD`
- Typecheck / build one project: `npx nx typecheck <name>` / `npx nx build <name>`
- Build image for one service: `TBD`

## Milestones
M0 repo hygiene and rulesets, M1 skeleton and Floci spike, M2 CI, M3 compose + HTTPS + one-command start, M4 shared foundations, M5 auth, M6 posts, M7 users and gRPC, M8 cover image + CDN, M9 comments, M10 outbox + search, M11 email, M12 translation, M13 WebSockets, M14 hardening, M15 Kubernetes on `kind`, M16 deploy (deferred). Add infra to compose only when its milestone needs it.

## How Claude should work here
- Plan first for anything beyond one file. Wait for approval on structural changes.
- One milestone item is one small PR on its own branch. Do not bundle.
- Claude pushes branches only when asked. The owner opens and merges PRs. Never `gh pr create` or merge unless told. Never touch `main` or `development` directly.
- Do not commit unless asked.
- Never add a dependency, service, queue or AWS resource outside the current milestone without asking. Budget is tight, so state the cost of anything that adds an AWS resource.
- Keep this file and the Commands section current in the same PR that changes them.
- Run lint and affected tests before saying work is done. Report failures as they are.
- Do not delete or overwrite files, volumes or migrations without showing the target first.
- Prefer the simplest thing that is still production-grade, and say so when something is over-engineered.
- Record each decision as a short ADR in `docs/decisions/NNNN-title.md`.
