#!/bin/sh
# Prod-like mode (`npm run stack`, ADR 0008): the infrastructure plus every service from its
# production image, built from the current source. Use it to check what a deploy would run
# (the image, its non-root user, env handling, graceful shutdown) before a PR or release.
set -eu

sh scripts/preflight.sh

# Point the edge proxy at the gateway container instead of the host. Compose sees the changed
# value and recreates the proxy; `npm run dev` later recreates it with the host value again.
# The frontend stays on the host (`ng serve`), since its image lives in the FE repo.
export GATEWAY_UPSTREAM=gateway:3000

# Keep only 10% of normal traces, as production would; failing (5xx) and slow traces are always
# kept (docker/jaeger/config.yaml). The same trick as above: compose sees Jaeger's changed value
# and recreates it, and `npm run dev` / `npm run infra:up` recreate it with the default 100.
# Either switch empties the traces Jaeger has stored, since they live in its memory only.
export TRACE_SAMPLE_PERCENT=10

# --build rebuilds the images from the current source, so the stack never runs stale code.
docker compose --profile app up -d --wait --build

printf '\n%s\n%s\n' \
  'Prod-like stack is up: https://localhost (services from their images, not hot-reloaded).' \
  'Stop with: npm run infra:down' >&2
