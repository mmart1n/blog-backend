#!/bin/sh
# Creates the local HTTPS certificate for the edge proxy (docker/nginx, ADR 0009).
#
# mkcert signs a certificate for localhost with a local certificate authority (CA) that only
# this machine trusts, so the browser shows a normal padlock instead of a warning. Real HTTPS
# matters locally: `__Host-` cookies are only accepted when the Secure flag is set, so the auth
# flow (M5) is tested the way it runs in prod.
#
# One-time setup per machine, run by you, not by this script:
#   brew install mkcert && mkcert -install
# `mkcert -install` adds the CA to the system keychain and asks for your password.
#
# The CA's private key stays in `mkcert -CAROOT` on this machine. Never commit or share it:
# anyone holding it can create certificates your browser trusts for ANY site.
set -eu

if ! command -v mkcert >/dev/null 2>&1; then
  echo "mkcert is not installed. Run: brew install mkcert && mkcert -install" >&2
  exit 1
fi

dir="docker/nginx/certs"
mkdir -p "$dir"

mkcert -cert-file "$dir/localhost.pem" -key-file "$dir/localhost-key.pem" \
  localhost 127.0.0.1 ::1

# nginx in the container runs as uid 101, a different user from yours, so it needs read access
# to the key. Acceptable here: the key is only valid for localhost and the folder is gitignored.
chmod 644 "$dir/localhost-key.pem"

echo "Certificate written to $dir (gitignored)."
