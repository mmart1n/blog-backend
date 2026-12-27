# 0015: Edge security defaults

Status: accepted

## Context
ADR 0006 requires `helmet` on every response, a client IP trusted only for the configured proxy hops, and an `Origin` check on every state-changing request, login included. CLAUDE.md requires a CORS allowlist from config, empty by default. What was open: what the gateway does when a header or a setting is missing, and how the write allowlist and the CORS list relate.

## Decision
- **A write without an `Origin` header is refused** (`403 ORIGIN_NOT_ALLOWED`), like one from a foreign origin. Browsers send `Origin` on cross-site writes and, in current versions, on same-site ones, so only non-browser clients (Postman, curl, scripts) leave it out, and they can add it. Safe methods (`GET`, `HEAD`, `OPTIONS`) are never checked; any other method is treated as a write.
- **Only `Origin` is checked, not `Sec-Fetch-Site`.** ADR 0006 allows either. `Origin` is enough for every browser we support, and one rule is easier to test and to reuse on the WebSocket handshake (M13).
- **The allowlist fails closed:** it is required, and an empty one refuses every write.
- **Writes are allowed from `PUBLIC_ORIGIN` plus `CORS_ALLOWED_ORIGINS`; CORS only covers `CORS_ALLOWED_ORIGINS`.** Same-origin requests ignore CORS, so the site's own origin has no place in that list.
- **`PUBLIC_ORIGIN` is required, with no default:** a wrong value would refuse every write, so a missing one stops the gateway at startup instead.
- **`TRUST_PROXY_HOPS` defaults to 0:** trusting a proxy that is not there lets any client fake its IP; not trusting one that is there only makes every client share one rate-limit counter. A forgotten setting causes the harmless mistake. `.env.example` and `compose.yaml` set 1 for the local nginx.
- **Every origin in config is checked at startup** to be a bare origin (`https://host[:port]`, no path, no trailing slash), because a value that can never equal a browser's `Origin` would block its site silently.
- **The gateway does not send `Strict-Transport-Security`,** the one `helmet` default turned off. Browsers remember it per host name, not per port, so sending it from `https://localhost` could block plain `http://localhost` for every other project on the machine. The production edge sets it, as ADR 0009 decided.

## Consequences
- Postman and curl need `Origin: https://localhost` on writes locally (documented in `docs/errors.md`).
- Every deployment must set `PUBLIC_ORIGIN`, and the hop count must be revisited with the hosting choice at M14. The edge chosen there must set HSTS.
- ADR 0006's "`Origin` (or `Sec-Fetch-Site`)" is narrowed to `Origin` by this ADR.

## Alternatives considered
- **Allow writes without `Origin`:** common practice, and still blocks browser CSRF, since a forging browser always sends the header. Refused for a stricter default in a security showcase, at the cost of one header in API tools.
- **`Sec-Fetch-Site` as well, or instead:** a second header to reason about for no extra protection here.
- **One list for both writes and CORS:** simpler config, but it would put our own origin into CORS answers and mix two different questions (who may send, who may read).
- **`TRUST_PROXY_HOPS` default 1:** right locally, but a deployment with no proxy in front would let clients fake their IP until someone noticed.
