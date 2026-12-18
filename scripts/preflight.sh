#!/bin/sh
# Checks the one-time local setup before `npm run infra:up` starts compose.
#
# Without it, a fresh clone fails in confusing ways: compose complains about a single variable
# when `.env` is missing, and with no certificate the proxy container crash-loops with an nginx
# error about a missing .pem file, until `--wait` gives up. Here each missing step is named
# once, together with the command that fixes it.
set -u

missing=0

if [ ! -f .env ]; then
  echo "✗ .env is missing. Run: cp .env.example .env" >&2
  missing=1
fi

if [ ! -f docker/nginx/certs/localhost.pem ] || [ ! -f docker/nginx/certs/localhost-key.pem ]; then
  echo "✗ The local HTTPS certificate is missing. Run: npm run certs" >&2
  echo "  (first time on this machine: brew install mkcert && mkcert -install)" >&2
  missing=1
fi

if [ "$missing" -ne 0 ]; then
  echo "Local setup is incomplete, so infra was not started." >&2
  exit 1
fi
