# 0018: Rate limiting in the gateway

Status: accepted

## Context
ADR 0006 sets the rules: the limits per route group, counts in Redis, the IP address taken from `X-Forwarded-For` only for the trusted proxy hops, `429` with `Retry-After`, and which limits fail closed or open when Redis is down. ADR 0017 sets up the Redis client underneath, which rejects every command at once during an outage (`ClientOfflineError`). This ADR is about how the gateway does it: which libraries, how the limiters share Redis, and where the fail-open or fail-closed choice is made. M4 added the default limit (300 a minute for everything under `/api`), M5 the limits of the auth endpoints. The others come with their routes (comments in M9, translations in M12).

## Decision
- **`express-rate-limit` with `rate-limit-redis` as its store.** The first is the usual Express middleware: it counts, sets the headers and calls our handler when a limit is reached. The second keeps the counts in Redis, so every gateway instance shares one count per IP address. It counts with a Lua script that Redis runs as one step, so two requests arriving at the same moment can't both read the old count.
- **One factory, `createRateLimiter`, in `apps/gateway/src/rate-limit/`.** Each limit is a `RateLimitPolicy`: a name, a limit, a window and a fail mode. Routes get a limiter from a policy and never set up `express-rate-limit` themselves, so every limit answers the same way.
- **One store per limiter, with the key prefix `rl:<name>:`** (for example `rl:default:203.0.113.7`). Two limiters can then never count into the same key, and `KEYS rl:login-ip:*` in `redis-cli` shows one limiter's counts. `express-rate-limit` also refuses a store shared by two limiters (`ERR_ERL_STORE_REUSE`).
- **A fixed window.** The count starts at the first request and resets when the window ends. Someone can send up to twice the limit across the edge of two windows. That is accepted: it costs one Redis call per request, and the limits are there against floods and guessing, not to meter exact use.
- **The key is `req.ip`,** which Express takes from `X-Forwarded-For` by counting `TRUST_PROXY_HOPS` entries from the right, so the left entries, which whoever sends the request can write, never count. IPv6 addresses are grouped by their first 56 bits (the library's default), because one home connection usually gets a whole block of addresses and could otherwise pick a new one for every request.
- **The default limit counts a logged-in user by their user id** (`rl:default:user:<user id>`), and everyone else by IP address. People who share an address, for example in an office, then don't use up each other's limit. Only a session that was really found in Redis counts as logged in (ADR 0029). Otherwise, someone could send a new made-up cookie with every request and get a fresh limit each time.
- **A limiter can count by something else than the IP address.** It then gets a `countBy` function that takes the request and returns the key. `undefined` means "nothing to count by": the request goes through uncounted, without asking Redis. The limiter knows nothing about emails or users.
- **Each auth endpoint has two limiters, by IP address and by email** (`login-ip` and `login-email`), built together by `createAuthLimiters`. Each one stops an attack the other can't see: many computers guessing one account's password, and one computer trying a common password on many accounts. The IP limiter runs first, so an IP address that is already blocked can't use up other people's email limits.
- **Each auth endpoint counts on its own.** With one count for all of them, a new user who registers, mistypes the code twice, confirms and logs in would be blocked on the next request. Successful requests count too: for register and forgot password, those are the ones to limit.
- **The email is cleaned, then hashed.** Spaces around it are removed and capital letters made small, so every spelling shares one count. The key is the SHA-256 of the result, so no readable email is in Redis.
- **A missing or invalid email is not counted; the IP address still is.** The route's validation then answers `400`. This is only safe because the limiter and the routes check the email with the same schema (`emailSchema`). With two rules, a route could accept an email that the limiter skips, and its password could be guessed without the email limit.
- **The auth limits are constants in code,** not environment variables: nobody needs other numbers in another environment.
- **Fail open or closed is decided in our wrapper,** not with the library's `passOnStoreError` option. When the store fails, the wrapper either logs one `warn` line and lets the request through (open), or answers `503 RATE_LIMIT_UNAVAILABLE` (closed). With `passOnStoreError: true`, the library would log at `error` for every request, so one Redis outage would become hundreds of Sentry events. With `false`, it passes Redis's own error on, and our error middleware would turn it into a plain `500`.
- **The default limit fails open; the auth limits fail closed, and so will the one for new translations** (ADR 0006). A Redis outage should not take the whole API down, but it must not allow unlimited password guessing or paid translations either.
- **Headers:** the IETF draft-8 headers `RateLimit` (`"default"; r=297; t=42`: 297 requests left, the window resets in 42 s) and `RateLimit-Policy` (`"default"; q=300; w=60`), plus `Retry-After` on the `429`. The older `X-RateLimit-*` headers are off. CORS exposes the three, so a FE on another origin could read them.
- **The probes are not limited.** `/health/live` and `/health/ready` sit outside `/api`, so Docker or Kubernetes checking every few seconds never uses up anyone's limit.
- **The default limiter runs after CORS, the `Origin` check and the session lookup, before body parsing.** A preflight `OPTIONS` is answered by CORS and never counted. The lookup comes first because the limiter needs the user id from it. The price is that a request with two made-up cookies costs one lookup in Redis before it is counted (ADR 0029). A refused request costs no JSON parsing. The auth limiters sit on their routes, after body parsing, because the email is in the body.

## Consequences
- Each new limit is one policy plus a route, with its fail mode chosen there and then.
- A stranger can send 5 wrong logins for someone's email and block that person's login for up to 15 minutes. That is accepted: without the email limit, they could keep guessing the password from many IP addresses.
- People behind one IP address, such as an office, share its 5 logins in 15 minutes. Before they log in, they also share its 300 requests a minute.
- All browsers and devices of one user share that user's 300 requests a minute.
- The `RateLimit` header shows how many tries are left for an email, so a stranger can see that someone used it recently. It does not show whether the account exists, because every valid email is counted the same way.
- The hash hides an email from a casual look, but not from someone who can read Redis and has a list of emails to hash and compare. The keys are deleted after an hour at most.
- The counts live only in Redis memory. A Redis restart resets every count to 0, which at worst gives everyone one fresh window.
- After a Redis restart the Lua script is gone too (`NOSCRIPT`). `rate-limit-redis` loads it again and retries by itself; an integration test checks it.
- During a Redis outage, the default limit writes one `warn` line per request. That shows the length of the outage in the logs without turning each request into an error event.
- Integration tests run the gateway against a real Redis in Testcontainers: a count shared by two instances, a faked `X-Forwarded-For`, fail open, fail closed and a Redis restart. Their helpers live in `libs/integration-test-helpers`.

## Alternatives considered
- **`rate-limiter-flexible`:** more algorithms and its own fail-over options, but it is not Express middleware, so the headers, the `429` and the store wiring would be ours to write. `express-rate-limit` is the one most Express projects use.
- **Writing it ourselves with `INCR` and `EXPIRE`:** about twenty lines, but two commands that aren't one step, plus the header formats and IPv6 grouping to get right. The library already does all of it.
- **A sliding window or token bucket:** smoother at the edge of a window, but more Redis work per request for a gain these limits don't need.
- **Limiting in nginx (`limit_req`):** fast, but nginx counts per instance in its own memory, so two proxies would double the limit. It also knows nothing about users or routes from M5 on, and it can't answer with our `problem+json`.
- **`passOnStoreError`:** see the decision above: an `error` per request when on, a raw `500` when off.
- **A keyed hash (HMAC) for the email:** a list of emails would then be useless without the key, but it needs one more secret to store and rotate. Too much for counts that live an hour, next to sessions that are far more sensitive.
- **Counting only failed logins:** kinder to an office behind one IP address, but a second rule to explain, and wrong for register and forgot password.
- **Limits on the probes:** nothing to protect there, and a limit could fail a health check and restart a healthy container.
