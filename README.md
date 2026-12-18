# blog-backend

Backend Nx monorepo for a demo blog, built to show production-grade engineering practice: microservices (Express + TypeScript), REST/gRPC/events/WebSockets, PostgreSQL + DynamoDB, Redis, OpenSearch, Lambdas, tracing, CI/CD and more.

The Angular frontend and the Terraform infrastructure live in separate repositories.

## Status
M3 done: local infrastructure in compose (Postgres, Redis, Floci), an nginx HTTPS edge proxy, a one-command start with restart on save, a prod-like mode running the gateway's production image, and Trivy scans in CI. Next: M4, shared foundations. See [docs/plan.md](docs/plan.md) for the decisions and milestones, [docs/technologies.md](docs/technologies.md) for why each tool is used, and [CLAUDE.md](CLAUDE.md) for architecture and working rules.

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
npm test              # all projects
npm run test:affected # only what changed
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
npm run dev            # infra (Postgres, Redis, Floci, HTTPS proxy) + all services, restart on save
curl https://localhost/api/v1/health
# Ctrl+C stops the services; the infra keeps running for a fast restart
npm run infra:down     # done for the day: stop the infra, keep the data
```
`npm run infra:up` starts only the infra, for example to run one service with `npx nx serve <name>`.

Prod-like mode runs every service from its production image instead, to check what a deploy would run:
```sh
npm run stack          # infra + services from their images, https://localhost
npm run infra:down     # stops both modes
``` See [ADR 0008](docs/decisions/0008-local-dev-environment.md) and [ADR 0009](docs/decisions/0009-edge-proxy.md).
