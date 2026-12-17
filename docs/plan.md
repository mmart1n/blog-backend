# Project plan

Current decisions and build order for the blog backend. Individual decisions get their own ADR in `docs/decisions/` as they are implemented. This file is the overview.

## Decisions
| Area | Decision |
|------|----------|
| Monorepo | Nx, npm, TypeScript strict, Vitest |
| Identity | Cognito, emulated locally with Floci (confirmed by the M1 spike, ADR 0003) |
| Relational DB | PostgreSQL via Prisma, with committed migrations |
| Non-relational DB | DynamoDB (comments, translations) |
| Messaging | SNS + SQS, with DLQs and a transactional outbox |
| Search | OpenSearch (the real OpenSearch image locally) |
| Cache / sessions / pub-sub | Redis (ElastiCache in prod) |
| Gateway | Custom Express gateway |
| Local dev | Everything in containers, `docker compose watch`, local HTTPS proxy |
| Translation | LibreTranslate behind a provider interface |
| Observability | pino, OpenTelemetry (Jaeger locally), Sentry free tier, Prometheus/Grafana later |
| CI | GitHub Actions: ESLint, `nx affected` tests, 80% coverage on new code, SonarCloud (free, public repo), CodeQL, Dependabot |
| Prod target | AWS on EKS, created with Terraform and destroyed after demo windows. Deferred: local only for now |
| Swagger | On locally and in dev, off in prod |

## Milestones
Each milestone is split into small PRs. Infra is added to compose only when its milestone needs it.

| # | Milestone |
|---|-----------|
| M0 | Repo hygiene: `development` branch, rulesets, CODEOWNERS, README, ADR 0001 |
| M1 | Nx skeleton, gateway skeleton, `libs/config`, Floci spike (S3, SQS/SNS, Lambda, DynamoDB, Cognito, SES) |
| M2 | CI: lint, test, coverage, Sonar, CodeQL, Dependabot |
| M3 | Compose: Postgres, Redis, Floci, HTTPS proxy, one-command start with restart on save |
| M4 | Shared foundations: logging, tracing, Sentry, `problem+json`, retry and breaker, pagination types, i18n errors, security middleware |
| M5 | Auth: Cognito register/confirm/login/logout, two cookies, Redis session, CSRF, heartbeat, roles |
| M6 | Posts: page pagination, slugs, SEO block, sanitization, OpenAPI/Swagger |
| M7 | Users service, gRPC, circuit breaker |
| M8 | Cover image: presigned upload, image Lambda (WebP variants), CDN |
| M9 | Comments: DynamoDB, cursor pagination, events |
| M10 | Outbox, search Lambda, OpenSearch |
| M11 | Email Lambda (Mailpit locally, SES in prod), EN/BG templates |
| M12 | Translation service and cache |
| M13 | WebSocket notifications |
| M14 | Hardening: security tests, DLQs, idempotency, k6 load test, metrics |
| M15 | Kubernetes packaging, validated on `kind` |
| M16 | Deploy to EKS and Terraform contract (deferred) |

## Open items
- Cognito confirmation-code delivery locally (M5), and Lambda on `nodejs24.x` in Floci (M8). Both are noted in ADR 0003.
- Whether Sonar's AI review feature is free (confirm before relying on it).
- Production translation provider (LibreTranslate is used until then).
