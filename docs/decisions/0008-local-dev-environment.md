# 0008: Local development environment

Status: accepted

## Context
M3 needs a one-command local stack. CLAUDE.md asks for parity: the same containers and env var names locally and in prod, with only endpoints and secrets differing. The services are TypeScript run directly by Node 24 (`node --watch`), so the dev loop is "save, restart in under a second".

Those two goals pull in different directions. A fast loop wants the services on the host, and parity wants them in the same image prod runs. One mode cannot do both well, so we have two.

## Decision
Two ways to start, from one `compose.yaml` at the repo root (project name `blog`):

| Mode | Runs in Docker | Runs on the host | Used for |
|---|---|---|---|
| **Dev** | Infrastructure (Postgres, Redis, Floci, later the nginx proxy) | The Node services, with `nx serve` and restart on save | Everyday coding and debugging |
| **Prod-like** | Infrastructure and every service, from its built image | Nothing (the Angular SSR server may run on the host or later from its own image) | Checking the real image, its env and its non-root user before a PR or release |

- **Compose profiles switch the mode.** Infrastructure services have no profile, so a plain `docker compose up` starts dev mode. Each service image gets the profile `app`, so `docker compose --profile app up` adds the services for prod-like mode. One file keeps the two modes from drifting apart.
- **Same env var names in both modes, only hostnames differ.** In dev mode the services reach infra at `localhost`, and the proxy reaches the services at `host.docker.internal`. In prod-like mode everything uses compose service names (`postgres`, `gateway`). That is the parity rule: endpoints differ, names do not.
- **Commands.** Dev mode now: `npm run infra:up` starts the infrastructure and waits until every healthcheck passes, and `npm run infra:down` stops it and keeps the data. `npm run dev` starts dev mode (infra plus `nx serve`). `npm run stack` starts prod-like mode: it points the proxy at the containers (`GATEWAY_UPSTREAM=gateway:3000`) and builds and starts the `app` profile. `npm run infra:down` stops both modes (`--profile '*'`). The images follow ADR 0010.
- **Infra arrives with its milestone.** M3 has Postgres, Redis and Floci. Mailpit comes with M5 or M11, OpenSearch with M10, and the HTTPS proxy with the next M3 PR. The Docker socket for Floci's Lambda stays out until M8 (ADR 0003).
- **Images are pinned by digest** (`tag@sha256:...`). Docker uses only the digest, so a re-pushed tag cannot change what runs. Upgrades come as Dependabot PRs (M3).
- **Ports bind to `127.0.0.1` only.** By default Docker publishes on every interface, which makes the database reachable from the local network and bypasses the macOS firewall.
- **Credentials come from `.env`** (copied from `.env.example`). Compose uses `${VAR:?}`, so a missing value stops startup instead of starting a database with an empty password. The committed values are local-only and the containers listen on loopback. Real environments use a secret store.
- **Redis requires a password** locally too, because ElastiCache runs with AUTH. `REDIS_URL` then has the same shape everywhere.
- **One Postgres instance for now.** The per-service databases and roles (`users`, `blog`), which make "a service never reads another service's database" hold at the database level, come with the first Prisma schema in M6.
- **Wiping data is not a script.** `docker compose down --volumes` deletes the Postgres volume. Keeping it a typed command makes data loss deliberate.
- **App env schemas arrive with their first reader.** `DATABASE_URL`, `REDIS_URL` and the AWS endpoint join `libs/config` in the milestone whose code reads them (M5, M6), not before.

## Consequences
- Fast inner loop: native debugging and file watching on the host, with no bind-mount slowness on macOS and no `node_modules` mismatch between macOS and the Linux containers.
- **Dev mode has a parity gap:** the services do not run in the image prod runs. Prod-like mode closes it, and Trivy scans the same images in CI. Each new service adds its image and `app` profile in the milestone that creates it.
- Prod-like mode is still not production: Floci instead of AWS, no TLS between services, one replica each. Kubernetes on `kind` (M15) is the closest local copy of a deploy.
- The Cognito issuer differs by mode: `http://localhost:4566/<poolId>` in dev, and `http://floci:4566/<poolId>` in prod-like mode, where Floci runs with `FLOCI_HOSTNAME=floci` (ADR 0003). The issuer comes from config, never from code.
- The M1 spike (`spikes/floci/`) uses the same port 4566, so only one of the two stacks runs at a time. The spike stays until integration tests cover Floci (M4 or later).

## Alternatives considered
- **Only dev mode:** fastest, but an image problem (missing file, wrong user, env var only set on the host) would first show up in CI or a deploy.
- **Only everything in compose, with source bind-mounted into the app containers:** better parity, but slower file watching on macOS, a second `node_modules` for Linux, and a harder debugger setup. It also still is not the built image, so it does not replace prod-like mode.
- **Floci's own Postgres and Redis emulations:** fewer containers, but not the real engines. ADR 0003 already chose the real images.
