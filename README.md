# blog-backend

Backend Nx monorepo for a demo blog, built to show production-grade engineering practice: microservices (Express + TypeScript), REST/gRPC/events/WebSockets, PostgreSQL + DynamoDB, Redis, OpenSearch, Lambdas, tracing, CI/CD and more.

The Angular frontend and the Terraform infrastructure live in separate repositories.

## Status
M1 in progress: Nx skeleton, `libs/config` and the gateway skeleton. See [docs/plan.md](docs/plan.md) for the decisions and milestones, and [CLAUDE.md](CLAUDE.md) for architecture and working rules.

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
```sh
cp .env.example .env   # compose needs it
npm run certs          # once: local HTTPS certificate for https://localhost
npm run infra:up       # Postgres, Redis, Floci and the HTTPS proxy, waits until healthy
npx nx serve gateway   # restarts on save
curl https://localhost/api/v1/health
npm run infra:down     # stop, keep the data
```
