# blog-backend

Backend Nx monorepo for a demo blog, built to show production-grade engineering practice: microservices (Express + TypeScript), REST/gRPC/events/WebSockets, PostgreSQL + DynamoDB, Redis, OpenSearch, Lambdas, tracing, CI/CD and more.

The Angular frontend and the Terraform infrastructure live in separate repositories.

## Status
M4 of 16 done. The groundwork is in place, and the blog features themselves start with M6. What is there today:

- **Local stack:** compose with Postgres, Redis, Floci (a local AWS) and Jaeger behind an nginx HTTPS proxy, started with one command. A prod-like mode runs the gateway's production image.
- **CI:** lint, unit and integration tests, a coverage gate, CodeQL, Trivy, and a Sonar quality gate on releases.
- **Observability:** structured logs with secrets removed, one id per request across all log lines, traces in Jaeger with tail sampling, and errors in Sentry.
- **API basics:** `problem+json` errors with stable codes in English and Bulgarian, strict request validation, and pagination helpers.
- **Security:** `helmet`, an `Origin` check against CSRF, rate limiting in Redis, and a `fetch` that only calls allowed hosts (SSRF).
- **Reliability:** graceful shutdown and server timeouts. A library with timeouts, retries and a circuit breaker is ready for the first calls between services (M6).

Next: M5, login and sessions. See [docs/plan.md](docs/plan.md) for the decisions and milestones, [docs/technologies.md](docs/technologies.md) for why each tool is used, and [CLAUDE.md](CLAUDE.md) for architecture and working rules.

## Requirements
- Node.js 24 (`nvm use`)
- Docker
- mkcert, for local HTTPS (`brew install mkcert && mkcert -install`, once per machine)

## Branching
`main` (production) and `development` are protected. Work happens on `feature/*`, `fix/*` and `chore/*` branches, merged into `development` by pull request. Merged branches are deleted automatically on GitHub. See [docs/decisions/0002-branching-and-repository-rules.md](docs/decisions/0002-branching-and-repository-rules.md).

## Commands
```sh
npm install
npm run lint
npm test                 # unit tests, all projects
npm run test:affected    # unit tests, only what changed
npm run test:integration # against real services in containers, needs Docker
npm run coverage
```

### Run locally
First time on a machine:
```sh
brew install mkcert && mkcert -install   # local certificate authority, asks for your password
cp .env.example .env
npm run certs                            # HTTPS certificate for https://localhost
```

Every day:
```sh
npm run dev            # infra (Postgres, Redis, Floci, Jaeger, HTTPS proxy) + all services, restart on save
curl https://localhost/api/v1/health
open http://localhost:16686   # Jaeger: see the traces of your requests
# Ctrl+C stops the services; the infra keeps running for a fast restart
npm run infra:down     # done for the day: stop the infra, keep the data
```
`npm run infra:up` starts only the infra, for example to run one service with `npx nx serve <name>`.

Prod-like mode runs every service from its production image instead, to check what a deploy would run:
```sh
npm run stack          # infra + services from their images, https://localhost
npm run infra:down     # stops both modes
```
See [ADR 0008](docs/decisions/0008-local-dev-environment.md) and [ADR 0009](docs/decisions/0009-edge-proxy.md).
