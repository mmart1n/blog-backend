# Project plan

Current decisions and build order for the blog backend. Individual decisions get their own ADR in `docs/decisions/` as they are implemented. This file is the overview.

## Decisions
| Area | Decision |
|------|----------|
| Monorepo | Nx, npm, TypeScript strict, Vitest |
| Services | `gateway`, `users`, `blog`, `notifications`, `worker`, plus `lambda-image-processor` (ADR 0005) |
| Identity | Cognito, emulated locally with Floci (confirmed by the M1 spike, ADR 0003) |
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
| M4 | Shared foundations: logging with redaction, tracing, Sentry with scrubbing, `problem+json`, retry and breaker, pagination types, i18n errors, security middleware (`helmet`, `trust proxy`, `Origin` check, strict zod, body limits, rate limiting, SSRF allowlist) |
| M5 | Auth: Cognito register/confirm/login/logout, `__Host-` cookies rotated on login, Redis session with per-user session set, CSRF, heartbeat, roles, change/forgot/reset password, log out everywhere |
| M6 | Users service and gRPC: profiles, `locale`, gateway to `users` over gRPC, access-token forwarding and verification, circuit breaker |
| M7 | Blog service, posts: HTML sanitization, page pagination, slugs with history and 301, SEO block, sitemap data, OpenAPI/Swagger |
| M8 | Cover image: presigned POST, image Lambda (magic bytes, pixel limit, metadata strip, WebP variants), CDN |
| M9 | Comments in `blog`: Postgres, cursor pagination, author edit and delete, admin delete, moderation, author names from `users` over gRPC with fallback, events |
| M10 | Outbox, `worker` service, search indexing, OpenSearch |
| M11 | Email in `worker` (Mailpit locally, SES in prod), EN/BG templates, account deletion flow, scheduled jobs |
| M12 | Translation in `blog`: DynamoDB cache, access rules and limits, output sanitization |
| M13 | WebSocket notifications |
| M14 | Hardening: decide hosting first, authorization test matrix, DLQs, idempotency, OWASP ZAP baseline in CI, `SECURITY.md`, k6 load test, metrics |
| M15 | Kubernetes packaging, validated on `kind` |
| M16 | Deploy to AWS and Terraform contract (deferred) |

## Open items
- Cognito code delivery locally (sign-up confirmation and password reset, M5), and Lambda on `nodejs24.x` in Floci (M8). Both are noted in ADR 0003.
- Whether `__Host-` cookies work on `http://localhost` (M5).
- Whether Cognito already removes unconfirmed users, before building the purge job (M11).
- Source of the EN and BG word lists for moderation (M9).
- Whether Sonar's AI review feature is free (confirm before relying on it).
- Production translation provider (LibreTranslate is used until then).
