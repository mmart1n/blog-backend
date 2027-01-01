# Project plan

Current decisions and build order for the blog backend. Individual decisions get their own ADR in `docs/decisions/` as they are implemented. This file is the overview.

## Decisions
| Area | Decision |
|------|----------|
| Monorepo | Nx, npm, TypeScript strict, Vitest |
| Services | `gateway`, `users`, `blog`, `notifications`, `worker`, plus `lambda-image-processor` (ADR 0005) |
| Identity | Cognito, emulated locally with Floci (ADR 0003). The codes for sign-up and password reset arrive in Mailpit (ADR 0025) |
| Relational DB | PostgreSQL via Prisma, with committed migrations; one database each for `users` and `blog` |
| Non-relational DB | DynamoDB (translation cache) |
| Messaging | SNS + SQS, with DLQs and a transactional outbox |
| Scheduled jobs | In `worker`, cron schedule with a Redis lock (ADR 0005) |
| Search | OpenSearch (the real OpenSearch image locally) |
| Cache / sessions / pub-sub / locks | Redis (ElastiCache in prod) |
| Gateway | Custom Express gateway; gRPC to `users` and `blog` |
| FE topology | One origin: Angular at `/`, gateway at `/api/v1` (forwarded unchanged). CORS allowlist from config, empty by default |
| Local dev | Everything in containers, `docker compose watch`, local HTTPS proxy |
| Post content | HTML from a rich-text editor, sanitized on write. Comments are plain text |
| Translation | LibreTranslate behind a provider interface |
| Moderation | `ModerationProvider`, first implementation a normalized EN and BG word list |
| Security | ADR 0006 |
| Observability | pino, OpenTelemetry (Jaeger locally), Sentry free tier, Prometheus/Grafana later |
| CI | GitHub Actions: ESLint, `nx affected` tests, 80% coverage on new code, SonarCloud (free, public repo), CodeQL, Dependabot; later Trivy (M3) and OWASP ZAP baseline (M14) |
| Hosting | No spend for now. Where the demo runs is decided at the start of M14; AWS stays the deploy-ready target |
| Swagger | On locally and in dev, off in prod (enforced by a test) |

## Milestones
Each milestone is split into small PRs. Infra is added to compose only when its milestone needs it.

| # | Milestone |
|---|-----------|
| M0 | Repo hygiene: `development` branch, rulesets, CODEOWNERS, README, ADR 0001 |
| M1 | Nx skeleton, gateway skeleton, `libs/config`, Floci spike (S3, SQS/SNS, Lambda, DynamoDB, Cognito, SES) |
| M2 | CI: lint, test, coverage, Sonar, CodeQL, Dependabot |
| M3 | Compose: Postgres, Redis, Floci, HTTPS proxy with `/api` routing, one-command start with restart on save. Non-root images pinned by digest, Trivy in CI, Dependabot for `docker` |
| M4 | Shared foundations: logging with redaction, tracing, Sentry with scrubbing, `problem+json`, retry and breaker, pagination types, i18n errors, security middleware (`helmet`, `trust proxy`, `Origin` check, strict zod, body limits, rate limiting, SSRF allowlist). Node runtime: shared graceful-shutdown helper (readiness to 503, drain HTTP/gRPC/WebSocket, finish in-flight messages, close Prisma and Redis, forced exit after a deadline), HTTP server timeouts (`keepAliveTimeout` above the proxy's idle timeout, `headersTimeout`, `requestTimeout`), crash handlers (`unhandledRejection` and `uncaughtException`: log, report to Sentry, exit) |
| M5 | Auth: Cognito register/confirm/login/logout, `__Host-` cookies rotated on login, Redis session with per-user session set, CSRF, heartbeat, roles, change/forgot/reset password, log out everywhere |
| M6 | Users service and gRPC: profiles, `locale`, gateway to `users` over gRPC, access-token forwarding and verification, circuit breaker. First Prisma schema: migrations run as their own step before the service starts, never inside app startup. ESLint rule against raw unsafe SQL, in the PR that installs Prisma (version in open items) |
| M7 | Blog service, posts: HTML sanitization, page pagination, slugs with history and 301, SEO block, sitemap data, OpenAPI/Swagger. HTTP caching for public reads (`ETag`, `Cache-Control`). Seed script (`npm run seed`: demo admin and user accounts, demo posts). Breaking-change check on `openapi.json` in CI (`oasdiff`) |
| M8 | Cover image: presigned POST, image Lambda (magic bytes, pixel limit, metadata strip, WebP variants), CDN |
| M9 | Comments in `blog`: Postgres, cursor pagination, author edit and delete, admin delete, moderation, author names from `users` over gRPC with fallback, events |
| M10 | Outbox, `worker` service, search indexing, OpenSearch |
| M11 | Email in `worker` (Mailpit locally, SES in prod), EN/BG templates, account deletion flow, scheduled jobs. Admin dashboard (see below). Decide the BE i18n library here, in an ADR (likely i18next with key extraction): emails are the first free text to translate. Error titles stay a typed table keyed by code (#77) |
| M12 | Translation in `blog`: DynamoDB cache, access rules and limits, output sanitization. Feature flags (see below) |
| M13 | WebSocket notifications |
| M14 | Hardening: decide hosting first, authorization test matrix, DLQs, idempotency, OWASP ZAP baseline in CI, `SECURITY.md`, k6 load test, metrics. CAPTCHA on register, login, forgot password and new comments (provider in open items) |
| M15 | Kubernetes packaging, validated on `kind`. Memory: every container gets a limit, sized from the M14 load tests, and Node starts with `--max-old-space-size-percentage=75`, so a leak ends in a readable "heap out of memory" error (exit 134) before Linux kills the container silently (exit 137). The other 25% is for buffers and Node itself, which the flag does not count. Check that the percentage follows the container's limit, not the machine's memory |
| M16 | Deploy to AWS and Terraform contract (deferred) |

## Admin dashboard (M11)
Statistics about the blog for the admin, to show SQL aggregation and caching.
- Numbers: comments per day and the most discussed posts (from `blog`), new users per day (from `users`).
- One endpoint for the admin only, for example `GET /api/v1/admin/stats?days=30`. The gateway asks both services over gRPC, because no service reads another's database, and each service checks the role again.
- The services count with SQL (`GROUP BY` per day) on indexed columns, and the result is cached in Redis for a short time. A table with ready daily numbers, filled by the `worker`, comes only if measurements show that the queries are too slow.
- The API returns numbers only. The FE draws the charts.
- Not part of this: technical metrics about the servers, such as request times and error rates (M14).
- Open until M11: which time zone a "day" uses, how days without data are returned, and whether deleted comments count.

## Feature flags (M12)
Runtime switches the admin can flip without a redeploy, to show the kill-switch pattern.
- Flags live in Redis, with defaults from `libs/config`. Services cache them in memory for a few seconds.
- `PUT /api/v1/admin/flags/{name}` (admin only) changes a flag. `GET /api/v1/flags` returns the public flags, so the FE can hide a button instead of showing an error.
- `translations.create`: when off, cached translations are still served and new ones get `503 FEATURE_DISABLED`. This is the switch to pull when the translation provider is down or too expensive.
- `comments.write`: when off, comments are read-only (create and edit get `503 FEATURE_DISABLED`), for example during spam or maintenance.
- Whether to use the OpenFeature SDK with a small Redis provider (the vendor-neutral standard, one dependency) or a few lines of own code is decided in M12.

## Open items
- Lambda on `nodejs24.x` in Floci (M8, noted in ADR 0003).
- How to keep the local Cognito users and the Postgres profiles in step when only one of the two volumes is wiped (M6, ADR 0025).
- Login on real Cognito (M16, [ADR 0028](decisions/0028-login-and-logout.md)): whether it also answers "not confirmed" to a wrong password, as Floci does, whether a login with an unknown email takes a different time than one with a wrong password, and what the setting `PreventUserExistenceErrors` changes. Our answer is the same `401` in all these cases, so only the time could show who is registered.
- Registration on real Cognito: whether 5 s is the right time limit, which error a resend gets for a confirmed account, whether our secret hash is accepted, and whether a reached email limit gives `LimitExceededException` with the account created, as the AWS docs say (M16, [ADR 0026](decisions/0026-registration.md)).
- Prisma 7 or 8, in an ADR (M6). Version 8 came out on 22 December 2026 as a redesign: new packages, no `schema.prisma`, and a different way to write raw SQL. Version 7 gets fixes until 22 June 2028. `npm install prisma` without a version installs 8.
- Whether Cognito already removes unconfirmed users, before building the purge job (M11).
- Source of the EN and BG word lists for moderation (M9).
- OpenFeature SDK or own code for feature flags (M12).
- Whether Sonar's AI review feature is free (confirm before relying on it).
- Production translation provider (LibreTranslate is used until then).
- Hosting at M14: self-hosted from the Mac through a Cloudflare Tunnel (outbound-only, no open ports, home IP hidden, real domain with a publicly trusted certificate in front of the nginx edge, free but needs a domain on Cloudflare) or AWS (CloudFront + ALB, about 16–20 USD a month for the ALB). The trusted proxy hop count follows the choice. The chosen edge must also set `Strict-Transport-Security`, because the gateway does not send it (ADR 0015).
- CAPTCHA provider at M14, in an ADR: Google reCAPTCHA or Cloudflare Turnstile. Both are free at our scale and their keys are tied to the domain, so the choice follows hosting. reCAPTCHA sets Google tracking cookies, which in the EU likely needs a consent banner and would break the rule that the site sets no cookies beyond the two auth cookies; Turnstile sets none and fits a Cloudflare Tunnel.
