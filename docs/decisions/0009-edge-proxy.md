# 0009: Edge proxy (nginx locally, CloudFront + ALB on AWS)

Status: accepted

## Context
The app is two servers, the Angular SSR server (separate repo) and the API gateway. CLAUDE.md requires one origin: the proxy serves Angular at `/` and forwards `/api/*` to the gateway unchanged. One origin matters for security. The `__Host-` session cookie is only sent back to the origin that set it, and with one origin there is no CORS and no cross-site cookie. The cookie also needs the `Secure` flag, so local development needs real HTTPS.

On AWS that job belongs to managed services. AWS has no managed nginx, and nothing local plays the part of CloudFront or an ALB.

## Decision
- **One edge proxy, the same routing rules everywhere, a different tool in each place:**

  | Where | Edge | Routing |
  |---|---|---|
  | Local (dev and prod-like mode, ADR 0008) | nginx in compose | `location /api/` to gateway, `location /` to Angular SSR |
  | AWS (M16) | CloudFront (TLS with an ACM certificate in `us-east-1`, CDN, HSTS) in front of an ALB | ALB listener rules: `/api/*` to the gateway target group, default to the Angular SSR target group |
  | Kubernetes on `kind` (M15) | Ingress or Gateway API controller, chosen in M15 | The same two rules as YAML |

  nginx is not deployed to AWS. Behind an ALB it would only add a hop to patch and pay for.
- **Image:** `nginxinc/nginx-unprivileged` (alpine, pinned by digest). It runs as uid 101 and listens on 8443. Compose publishes it as `127.0.0.1:443`, so the URL is plain `https://localhost`.
- **Config in `docker/nginx/`, split by owner:**
  - `nginx.conf` holds TLS, the shared proxy headers and the single `server` block.
  - `routes/api.conf` (backend) and `routes/frontend.conf` (frontend) hold one `location` each.
  - `templates/upstreams.conf.template` holds the upstream addresses. The image fills it in from `GATEWAY_UPSTREAM` and `FRONTEND_UPSTREAM` at start, so dev mode (`host.docker.internal`) and prod-like mode (compose service names) share one config.
- **HTTPS with mkcert.** `npm run certs` creates a `localhost` certificate signed by a local CA that only this machine trusts. The certificate is gitignored, and installing the CA (`mkcert -install`) is a one-time manual step.
- **Forwarded headers.** nginx is the first hop, so it overwrites `X-Forwarded-For` with the TCP peer address. A client-supplied value is dropped, so a caller cannot fake an IP to dodge rate limits. The gateway will trust exactly one proxy hop locally, and two on AWS (CloudFront and the ALB). That number is config (M4).
- **No HSTS locally.** Browsers remember HSTS per host name, not per port, so it would break plain `http://localhost` for every other project on the machine. CloudFront sets it in prod.
- **Limits:** request bodies to `/api/` are capped at 1 MB. Images never pass through the proxy: they go to S3 with a presigned POST (M8). The gateway enforces its own limit too (M4).
- **WebSockets:** upgrade headers are forwarded on every route. That covers Angular's dev live reload now and notifications in M13.
- **Probes stay internal.** `/health/live` and `/health/ready` are not routed to the gateway, so they never become public. The proxy has its own `/_edge/health` for the compose healthcheck.

## Consequences
- Auth and cookie code (M5) is tested over real HTTPS and one origin, as it runs in prod.
- Each developer installs mkcert once. `npm run infra:up` runs `scripts/preflight.sh` first, which stops with the exact command to run when `.env` or the certificate is missing.
- Locally the client IP the gateway sees is Docker's network gateway (for example `172.19.0.1`), not `127.0.0.1`. That is expected, and it is still the value nginx set, not one the client sent.
- An ALB costs roughly 16–20 USD a month even when idle, while CloudFront's free tier covers a demo. That cost is decided at M14 or M16, not now.

## Alternatives considered
- **Caddy:** automatic local HTTPS and a shorter config, but nginx is more widely used and its config maps directly onto ALB rules, CloudFront behaviors and Ingress rules.
- **Traefik:** label-based routing, more moving parts than one route table needs.
- **Angular dev-server proxy only:** keeps the FE and API on one origin in dev, but it runs without TLS by default and has no equivalent in prod-like mode.
- **An nginx per team (one in front of the FE, one in front of the BE):** each would still need an edge in front of it for the shared origin, so it is extra hops with no gain. Ownership is shown by the split route files instead.
