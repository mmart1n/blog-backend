# syntax=docker/dockerfile:1
#
# Production image for the gateway. Build from the repo root (the build context must contain the
# workspace root and the libs the gateway uses):
#   npm run image:gateway
#
# Multi-stage build: tools that are only needed to BUILD (TypeScript, Nx, dev dependencies, npm
# itself) stay in throwaway stages. The final image holds compiled JavaScript, production
# dependencies and the Node runtime, nothing else. Less code in the image means fewer CVEs and
# fewer tools for an attacker who gets code execution.
#
# Every base image is pinned by digest (ADR 0008), written literally in a FROM line:
# Dependabot updates image references it finds in FROM lines, not values hidden in ARGs.
# Build and runtime both use Debian 13 (trixie), so native modules compiled in the build stages
# (Prisma's engines from M6) match the runtime's C library.

# ---- base: the build image, written once and shared by the two build stages --------------
FROM node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6 AS base

# ---- build: install everything, compile TypeScript to JavaScript --------------------------
FROM base AS build
WORKDIR /repo

# Manifests first, source later: Docker caches each step, so `npm ci` reruns only when a
# package.json or the lockfile changes, not on every source edit.
COPY package.json package-lock.json ./
COPY apps/gateway/package.json apps/gateway/
COPY libs/config/package.json libs/config/
COPY libs/contracts/package.json libs/contracts/
COPY libs/http/package.json libs/http/
COPY libs/observability/package.json libs/observability/
COPY libs/redis/package.json libs/redis/
COPY libs/resilience/package.json libs/resilience/
# --ignore-scripts: npm would otherwise run every dependency's install scripts (preinstall,
# postinstall) during the build. That is how npm supply-chain worms such as Shai-Hulud (2025)
# spread: one compromised package runs code on every machine that installs it. Nothing here
# needs a script: only nx and fsevents have one, and neither is used in the image. A future
# dependency that really needs a build step (Prisma's client, M6) gets it as an explicit RUN.
RUN npm ci --ignore-scripts --no-audit --no-fund

COPY tsconfig.base.json ./
COPY libs/config/ libs/config/
COPY libs/contracts/ libs/contracts/
COPY libs/http/ libs/http/
COPY libs/observability/ libs/observability/
COPY libs/redis/ libs/redis/
COPY libs/resilience/ libs/resilience/
# Test helpers, needed here only because `tsc --build` follows project references. The redis
# lib's integration test imports them, and Nx records dependencies per project, not per file, so
# `nx sync` puts a reference to this lib into `libs/redis/tsconfig.lib.json`. Without its source,
# `tsc --build` stops at that missing reference. It is compiled here and then left behind: the
# runtime stage below copies only the `dist` folders the gateway runs, so neither the helpers nor
# Testcontainers reach the image.
COPY libs/integration-test-helpers/ libs/integration-test-helpers/
COPY apps/gateway/ apps/gateway/
# Same command as the `build` target in Nx (`tsc --build`), called directly so the image does
# not need the Nx daemon or the project graph. Project references build the libs (libs/config,
# libs/contracts, libs/http, libs/observability, libs/redis, libs/resilience,
# libs/integration-test-helpers) first.
# The binary is called by path, not through `npx`: if it were ever missing, npx would download
# whatever package answers to that name from the registry and run it.
RUN ./node_modules/.bin/tsc --build apps/gateway/tsconfig.lib.json

# ---- prod-deps: only the packages the gateway needs at runtime ----------------------------
FROM base AS prod-deps
WORKDIR /repo
COPY package.json package-lock.json ./
COPY apps/gateway/package.json apps/gateway/
COPY libs/config/package.json libs/config/
COPY libs/contracts/package.json libs/contracts/
COPY libs/http/package.json libs/http/
COPY libs/observability/package.json libs/observability/
COPY libs/redis/package.json libs/redis/
COPY libs/resilience/package.json libs/resilience/
# --workspace limits the install to the gateway and the workspace packages it depends on
# (@blog/config, @blog/contracts, @blog/http, @blog/observability, @blog/redis and
# @blog/resilience, linked as symlinks), including their own dependencies such as pino, zod,
# @redis/client and opossum. --omit=dev leaves out TypeScript, Vitest, ESLint, Nx, Testcontainers
# and pino-pretty.
RUN npm ci --omit=dev --workspace @blog/gateway --ignore-scripts --no-audit --no-fund

# ---- runtime: distroless, no shell, no npm, non-root ------------------------------------
# Distroless holds the Node binary and the system libraries it needs, and nothing else: no
# shell, no package manager, no curl. An attacker who gets code execution finds no tools to
# download or run anything, and Trivy has far less to report (ADR 0010). The trade-off:
# `docker exec sh` is impossible; debug with logs, `docker debug` or the `:debug` variant.
FROM gcr.io/distroless/nodejs24-debian13:nonroot@sha256:5fdb66b60fd1637afb585b529db7d4a3c58df77d6deecae93e6fb918844497fe AS runtime
WORKDIR /app
ENV NODE_ENV=production

# Files are copied as root and stay read-only for the app user, so a compromised process cannot
# rewrite its own code.
COPY --from=prod-deps /repo/package.json ./
COPY --from=prod-deps /repo/node_modules ./node_modules
# npm puts almost every package into the folder above. The exception: two versions of one package.
# Express needs `cookie` 0.7, the gateway needs `cookie` 2, and npm puts the second one here.
# Without this line, Node would find only Express's old version, and the gateway would crash at the
# start: "Named export 'parseCookie' not found". The tests can't see that, because they don't use the
# image. If the gateway ever has no such package left, npm doesn't create the folder, this line fails
# the build, and it can be deleted. If a lib gets such a folder, it needs its own line.
COPY --from=prod-deps /repo/apps/gateway/node_modules apps/gateway/node_modules
COPY --from=build /repo/libs/config/package.json libs/config/
COPY --from=build /repo/libs/config/dist libs/config/dist
COPY --from=build /repo/libs/contracts/package.json libs/contracts/
COPY --from=build /repo/libs/contracts/dist libs/contracts/dist
COPY --from=build /repo/libs/http/package.json libs/http/
COPY --from=build /repo/libs/http/dist libs/http/dist
COPY --from=build /repo/libs/observability/package.json libs/observability/
COPY --from=build /repo/libs/observability/dist libs/observability/dist
COPY --from=build /repo/libs/redis/package.json libs/redis/
COPY --from=build /repo/libs/redis/dist libs/redis/dist
COPY --from=build /repo/libs/resilience/package.json libs/resilience/
COPY --from=build /repo/libs/resilience/dist libs/resilience/dist
COPY --from=build /repo/apps/gateway/package.json apps/gateway/
COPY --from=build /repo/apps/gateway/dist apps/gateway/dist

# uid 65532 from the `nonroot` tag, stated explicitly so the intent is visible and a base image
# change cannot silently switch to root. Kubernetes `runAsNonRoot` (M15) checks for a number.
USER 65532:65532

EXPOSE 3000

# Exec form, with the distroless entrypoint `/nodejs/bin/node` in front. Node is PID 1 and gets
# SIGTERM directly, so the graceful shutdown in main.ts runs. With `npm start` in between the
# signal would not be forwarded and the orchestrator would kill the process mid-request.
# `--import` loads instrumentation.js before main.js, so tracing patches Express and Redis before
# the app loads them; tracing stays off unless OTEL_EXPORTER_OTLP_ENDPOINT is set. The `./` is
# needed: without it Node would look for a package named `apps` in node_modules.
# `--enable-source-maps` makes Node read the `.js.map` files `tsc` writes next to each `.js`
# (`sourceMap` in tsconfig.base.json) and rewrite every stack trace to the `.ts` file and line:
# `src/config.ts:42` instead of `dist/config.js:37`. Sentry reads that stack, so its frames point
# at the code we actually wrote too, with no upload of the maps. Without the flag the maps are
# ignored. The maps hold no source code (no `inlineSources`), only file names and positions.
CMD ["--enable-source-maps", "--import", "./apps/gateway/dist/instrumentation.js", "apps/gateway/dist/main.js"]
