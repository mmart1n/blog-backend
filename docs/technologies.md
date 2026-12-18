# Technologies and why each one is here

One short entry per tool: what it does, what gap it fills next to the other tools, and where it is used. A tool gets its entry in the same PR that introduces it. Decisions with alternatives live in the ADRs in [`decisions/`](decisions/); this page only explains purpose.

## Language and runtime

**Node.js 24**
- **What:** the JavaScript runtime every service runs on.
- **Why this version:** Node 24 runs TypeScript files directly (type stripping), so in development there is no build step and no `ts-node`. `node --watch` restarts a service on save.
- **Where:** every service, pinned in `.nvmrc` and `package.json` `engines`.

**TypeScript (strict)**
- **What:** JavaScript with types, checked before the code runs.
- **Why:** catches wrong shapes, missing fields and `undefined` at compile time instead of in production. `erasableSyntaxOnly` keeps to the subset Node can strip, so no `enum` or parameter properties.
- **Where:** all code. `nx typecheck` checks it in CI.

**Express**
- **What:** the HTTP framework for the services.
- **Why:** the most widely known Node web framework. It is small and unopinionated, so the production patterns (layering, error middleware, security headers) are written visibly instead of hidden in a framework.
- **Where:** `apps/gateway` now, every HTTP service later.

**zod**
- **What:** runtime validation with TypeScript types derived from the same schema.
- **Gap it fills:** TypeScript types disappear at runtime, so they cannot check what arrives from outside. zod checks env vars, request bodies and events at the edge, and the static type comes for free.
- **Where:** `libs/config` (env vars). Later: every request, response and event schema, and `openapi.json` generation (M7).

## Monorepo and tooling

**Nx**
- **What:** monorepo build system: runs lint, test, typecheck and build per project, and knows the dependency graph between them.
- **Gap it fills:** npm workspaces link the packages but do not know what a change affects. `nx affected` runs only the checks for projects a PR touches, and caching skips work already done.
- **Where:** the whole repo. ADR 0001.

**npm workspaces**
- **What:** links `apps/*` and `libs/*` as local packages (`@blog/config`).
- **Why:** shared code is imported like a real package, without relative paths across projects.

## Code quality and testing

**Vitest**
- **What:** the test runner, with built-in coverage (V8).
- **Why:** fast, native ESM and TypeScript support, and a Jest-compatible API.
- **Where:** `*.spec.ts` beside the code. `npm test`.

**Supertest**
- **What:** sends HTTP requests to an Express app in tests without opening a real port.
- **Where:** gateway route tests.

**ESLint + typescript-eslint**
- **What:** static analysis for bugs and bad patterns.
- **Gap it fills:** the compiler checks types, not intent. ESLint enforces project rules the compiler cannot, for example that only `libs/config` reads `process.env`.
- **Where:** `npm run lint`, and in CI.

**Prettier**
- **What:** automatic code formatting.
- **Gap it fills:** ESLint finds bugs, and Prettier ends formatting debates. Review diffs then show only real changes.
- **Where:** `npm run format:check`, and in CI.

**diff-cover**
- **What:** measures test coverage of the lines a PR changes, not of the whole repo.
- **Gap it fills:** a whole-repo percentage hides untested new code behind old tested code. The 80% gate applies to what the PR adds. ADR 0004.

## Security scanning and supply chain

| Tool | Looks at | Finds | Misses |
|---|---|---|---|
| **CodeQL** | Our own source code | Injection patterns, XSS, unsafe data flow | Third-party packages, images |
| **Dependabot** | `package.json`, GitHub Actions, image references in Dockerfiles and `compose.yaml` | Outdated and vulnerable dependencies, and opens update PRs | What is inside an image |
| **Trivy** | Built service images, Dockerfiles | Known CVEs in the image's OS and npm packages, secrets in layers, risky Dockerfile settings | Our own code logic |
| **SonarQube Cloud** | Our own source code | Bugs, code smells, duplication, coverage, security hotspots | Dependencies, images |

- **CodeQL:** GitHub's semantic code analysis. It follows data from input to dangerous calls, for example a request value reaching a query. Results appear in the repo's Security tab.
- **Dependabot:** GitHub's dependency updater. Updates arrive as reviewed PRs against `development`, with Nx packages grouped because they must move together.
- **Trivy:** open-source scanner from Aqua Security, the only tool here that looks inside the image a deploy would run. Dependabot and `npm audit` only read `package.json`, so a vulnerable `openssl` in the base image goes unnoticed by them, and CodeQL reads only our own code. CI builds each service image and fails on fixable HIGH or CRITICAL findings, and a weekly run catches CVEs published against unchanged images. Results go to the Security tab. It runs from its container image pinned by digest, not from its GitHub Action, after that action's tags were hijacked in March 2026. ADR 0004.
- **SonarQube Cloud:** quality gate on the release PR into `main` (its Free plan covers only `main`). SonarQube for IDE (connected mode, `.vscode/settings.json`) shows the same rules in the editor before a push.
- **Pinning by digest or commit SHA:** GitHub Actions are pinned to a commit SHA and Docker images to a `sha256` digest. A tag can be moved to different code, a hash cannot, so a compromised upstream cannot silently change what runs. Dependabot proposes the new hashes.

## CI

**GitHub Actions**
- **What:** runs the checks on every PR: format, lint, typecheck, build, tests with coverage, the coverage gate, Sonar, CodeQL, the PR title check (Conventional Commits) and the PR source check (only `development` and `hotfix/*` into `main`).
- **Why:** checks that run on every PR, and that the rulesets make required, cannot be skipped by forgetting them locally. ADR 0004 and ADR 0007.

## Local environment

**Docker Compose**
- **What:** starts the local infrastructure from one file (`compose.yaml`).
- **Why:** every developer gets the same Postgres, Redis and AWS emulator, with one command and nothing installed on the machine. ADR 0008.

**Docker multi-stage builds**
- **What:** one Dockerfile with several stages. Early stages install and compile, and the final stage copies only the result.
- **Gap it fills:** a service needs the compiler and dev dependencies to build, but not to run. Leaving them out makes the image smaller and removes packages that would only add CVEs. ADR 0010.
- **Where:** `apps/<name>/Dockerfile`, `npm run image:<name>`.

**Distroless base image**
- **What:** Google's minimal runtime images, holding only the language runtime (here Node 24) and its system libraries, with no shell and no package manager.
- **Gap it fills:** a normal base image ships a shell, npm and OS tools the service never uses, and they carry CVEs and give an attacker tools. On the gateway, `node:24-alpine` had 25 HIGH CVEs and distroless had none. ADR 0010.
- **Where:** the runtime stage of every service image.

**PostgreSQL**
- **What:** the relational database for `users` and `blog` (each with its own database, from M6).
- **Why:** posts, comments and profiles are relational data with constraints and transactions, which the transactional outbox also relies on (M10).

**Redis**
- **What:** in-memory data store.
- **Why:** fast shared state that every gateway replica sees: sessions (M5), rate-limit counters (M4), cache, pub/sub for WebSocket fan-out (M13) and locks for scheduled jobs (M11). In AWS this is ElastiCache.

**Floci**
- **What:** local emulator for the AWS services (Cognito, S3, SNS, SQS, DynamoDB, SES, Lambda) on one port.
- **Gap it fills:** the app talks to AWS through the SDK. Floci lets that same code run locally with no account and no cost, by changing only the endpoint. ADR 0003.

**nginx**
- **What:** reverse proxy, the single HTTPS entry point at `https://localhost`.
- **Gap it fills:** the Angular SSR server and the gateway are two servers, and the browser must see one origin for the session cookie. nginx routes `/api/*` to the gateway and everything else to Angular. It is the local stand-in for CloudFront + ALB on AWS. ADR 0009.

**mkcert**
- **What:** creates a local certificate authority and a `localhost` certificate that this machine trusts.
- **Why:** session cookies need HTTPS (`Secure`, `__Host-`), so auth is tested locally the same way it runs in prod. `npm run certs`.
