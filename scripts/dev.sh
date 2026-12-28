#!/bin/sh
# One-command local start (`npm run dev`, dev mode in ADR 0008).
#
# 1. Starts the infrastructure (Postgres, Redis, Floci, Mailpit, Jaeger, HTTPS proxy) and waits
#    until every healthcheck passes, so no service starts against a database that is not ready yet.
# 2. Runs every project's `serve` target with `node --watch`, so each one restarts on save.
#    New services join automatically when they get a `serve` target.
#
# Ctrl+C stops the services but leaves the infrastructure running, so the next `npm run dev`
# starts in about a second and Redis sessions survive. A reminder is printed on the way out.
set -eu

npm run infra:up

# Ctrl+C sends SIGINT to every process in the terminal's foreground group: this shell and Nx.
# Nx stops the services. This trap keeps the shell alive long enough to print the reminder.
# It must be ':' (a no-op handler) and not '' (ignore): an ignored signal is inherited by child
# processes, so Nx and the services would also ignore Ctrl+C and never stop.
trap ':' INT TERM

status=0
# `|| status=$?` keeps `set -e` from exiting before the reminder when Nx exits non-zero,
# which it does after Ctrl+C.
nx run-many -t serve --outputStyle=stream || status=$?

printf '\n%s\n%s\n' \
  'Services stopped. Postgres, Redis, Floci, Mailpit, Jaeger and the proxy are still running.' \
  'Done for the day? Run: npm run infra:down' >&2

exit "$status"
