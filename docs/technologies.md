# Technologies and why each one is here

One short entry per tool: what it does, what gap it fills next to the other tools, and where it is used. A tool gets its entry in the same PR that introduces it. Decisions with alternatives live in the ADRs in [`decisions/`](decisions/); this page only explains purpose.

The last section, [Production patterns](#production-patterns), explains techniques rather than tools: the traps that fail silently or only under real traffic. A pattern can be written up before its code lands, and each one names the milestone PR that implements it.

For the HTTP headers we use, and the ones worth knowing, see [http-headers.md](http-headers.md).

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
- **App settings, and the two meanings of `app.get`:** every Express app has a small settings store, `app.settings`. `app.set(name, value)` writes to it (`app.set('trust proxy', 1)`), and `app.get(name)` with **exactly one argument** reads it back (`app.get('trust proxy')` gives `1`). With a path and handlers, `app.get('/posts', handler)` is something else entirely: a GET route. Express tells them apart by the number of arguments. `app.disable('x-powered-by')` is `app.set('x-powered-by', false)`. Some settings make Express build a helper from the value: setting `trust proxy` also stores `trust proxy fn`, the function `req.ip` uses on every request to pick which `X-Forwarded-For` entry to believe. That is why the gateway's tests read `app.get('trust proxy')`: it proves the configured value reached the place Express actually uses.
- **Trap: tests that read the environment.** Nx loads `.env` into every target it runs, so locally a test sees your `.env`, while CI has none. A test that relies on a variable from `.env` passes on your machine and fails in CI, and a test of a default fails locally when `.env` sets that variable. Tests that load config set what they need with `vi.stubEnv(name, value)` and remove what they check the default of with `vi.stubEnv(name, undefined)`. To run tests the way CI does: `NX_LOAD_DOT_ENV_FILES=false npx nx run-many -t test`.

**zod**
- **What:** runtime validation with TypeScript types derived from the same schema.
- **Gap it fills:** TypeScript types disappear at runtime, so they cannot check what arrives from outside. zod checks env vars, request bodies and events at the edge, and the static type comes for free.
- **Where:** `libs/config` (env vars). Later: every request, response and event schema, and `openapi.json` generation (M7).
- **Trap: checks keep running after one fails.** Checks on the same value (`.min()`, `.email()`, `.url()`, `.refine()`) all run, even when an earlier one has already failed, so zod can report every problem at once: `z.string().min(10).email()` on `'ab'` gives two issues, "too short" and "invalid email". zod stops early only when the base type is wrong (a number where a string was expected skips every string check), or when a check is marked `{ abort: true }`, which skips the checks after it. So **a `.refine()` must never assume the checks before it passed**: it can receive any string. Ours once did `new URL(value)` after `.url()`, and `example.com` made it throw, turning a typo in `.env` into a stack trace instead of a clear config error. `URL.parse(value)`, which returns `null` instead of throwing, keeps the refine safe on its own (`originSchema` in `libs/config`).

**helmet**
- **What:** Express middleware that sets security headers on every response.
- **Gap it fills:** browsers have protections that are off unless the server asks for them, and Express asks for none. The main ones helmet turns on:
  - `X-Content-Type-Options: nosniff`: the browser must not guess that a JSON answer is HTML or a script, which could otherwise run attacker text as code.
  - `Content-Security-Policy`: a strict list of where scripts and styles may load from, which limits what injected HTML can do.
  - `X-Frame-Options` / `frame-ancestors`: other sites cannot show ours in a hidden frame (clickjacking).
  - It also removes `X-Powered-By: Express`, which tells attackers what we run and which known bugs to try.
- **The one default we turn off:** `Strict-Transport-Security` (HSTS). After one HTTPS visit, it makes the browser refuse plain HTTP to this host for a year, so a network attacker cannot downgrade the connection. That is right for a real domain, but browsers remember it per host name, not per port: sent from `https://localhost`, it could block `http://localhost` for every other project on the machine. The production edge sets it instead (ADR 0009).
- **Where:** first middleware in the gateway, so every response carries the headers, errors included. Swagger UI (M7) will need a looser `Content-Security-Policy` on its own route.

**express-rate-limit**
- **What:** Express middleware that counts requests per key (for us the IP address) in a time window, and stops a request once the count is over the limit. It also sets the headers that tell the FE where it stands:
  - `RateLimit: "default"; r=297; t=42`: under the limit named `default`, 297 requests are left, and the window resets in 42 s.
  - `RateLimit-Policy: "default"; q=300; w=60`: the rule itself, 300 requests per 60 s.
  - `Retry-After: 42` on the `429`: how many seconds to wait.
- **Gap it fills:** nothing else in the stack stops one sender from flooding the API, guessing passwords or running up the translation bill. helmet sets headers, CORS and the `Origin` check decide who may send, but none of them counts. ADR 0006 has the limits, ADR 0018 how they are built.
- **Where:** `apps/gateway/src/rate-limit/rate-limiter.ts`. `createRateLimiter({ policy, store, logger })` wraps it, so every limit answers the same way: over the limit, `429 RATE_LIMITED` as `problem+json`; store down, our fail-open or fail-closed rule. The default limit (300 a minute) covers everything under `/api` in `app.ts`. `createAuthLimiters` in `auth-limits.ts` builds the stricter ones for the auth endpoints, which count by IP address and by email. Comments (M9) and translations (M12) get theirs with their routes.
- **Pitfall: one store per limiter.** The counts live in the store, so two limiters sharing one would count into the same keys, and login attempts would use up the general limit. The library notices and logs `ERR_ERL_STORE_REUSE`. Each limiter gets its own store from `rateLimitStore(name)`.
- **Pitfall: `passOnStoreError`.** The library's own answer to "the store failed" is one switch for that limiter: `true` lets the request through but logs at `error` every time (an outage becomes hundreds of Sentry events), `false` hands Redis's raw error on, which our error middleware turns into a plain `500`. Neither fits, so our wrapper decides instead: one `warn` line and through (open), or `503 RATE_LIMIT_UNAVAILABLE` (closed).
- **Pitfall: the key is only as good as `req.ip`.** It comes from `trust proxy` (see [Trusted client IP for rate limiting](#production-patterns)). IPv6 addresses are grouped by their first 56 bits, because one home connection usually gets a whole block and could otherwise pick a new address, and a fresh limit, for every request.
- **Pitfall: Express 5 paths.** `app.use('/api/*', limiter)` throws at startup ("Missing parameter name"): Express 5 needs a named wildcard (`/*splat`). `app.use('/api', limiter)` already matches everything under `/api`, so no wildcard is needed.

**rate-limit-redis**
- **What:** a store for `express-rate-limit` that keeps the counts in Redis instead of in the gateway's memory.
- **Gap it fills:** the library's default store is a JavaScript object inside one process. With two gateway instances, each has its own counts, so someone gets twice the limit by landing on both, and every restart or deploy resets everyone. In Redis, every instance shares one count per key.
- **How it counts:** with a small Lua script that Redis runs as one step: add 1, set the expiry if the key is new, return the count and the time left. Two requests arriving at the same moment can't both read the old count, which separate `INCR` and `EXPIRE` calls would allow. The store loads the script once and then calls it by its hash (`EVALSHA`), so the script isn't sent with every request.
- **Where:** `createRedisStore(redis, name)` in `rate-limiter.ts`, called from `main.ts` with the shared Redis client. Keys look like `rl:default:203.0.113.7`; `redis-cli KEYS 'rl:*'` shows them.
- **Pitfall: a restarted Redis forgets the script.** It then answers `NOSCRIPT`. The store loads the script again and retries by itself, and an integration test restarts Redis to prove it. Without that, every request after a Redis restart would fail until the gateway was restarted too.
- **Pitfall: the `sendCommand` adapter.** The store doesn't know our Redis client; it gets a function that sends raw commands. The one-liner in its README doesn't compile with node-redis 6 types, so ours casts the reply (`as Promise<RedisReply>`), with a comment saying why.

**cookie** (M5)
- **What:** a small package that turns the `Cookie` header, one long text (`__Host-sid=abc; __Host-csrf=xyz`), into an object. We use only its `parseCookie`.
- **Gap it fills:** Express can set cookies (`res.cookie`), but it can't read them. The usual middleware for that, `cookie-parser`, only works inside Express. The WebSocket handshake (M13) has to read the same cookies without Express, so a plain function fits better.
- **Where:** `apps/gateway/src/session/session-cookies.ts`, the only file that knows our two cookies.
- **Pitfall: a cookie proves nothing.** Anyone can write anything into it. The value counts only once the session store has found a session for it.
- **Pitfall: two versions side by side.** Express brings `cookie` 0.7 and we use version 2, so npm puts ours into `apps/gateway/node_modules`. The Dockerfile must copy both folders. With only the main one, Node finds the old version, and the gateway crashes at the start, but only in the container.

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
- **Pitfall: the VS Code extension loads the wrong config.** The Vitest extension treats every file named like a Vitest config as one. `nx typecheck` writes type-only copies of ours into `out-tsc/` (`vitest.config.d.mts`), and the extension's default exclude skips `*.d.ts` but not `*.d.mts`, so the test panel fails with "config must export or return an object". `.vscode/settings.json` adds `**/out-tsc/**` to `vitest.configSearchPatternExclude`. The command line was never affected.

**Supertest**
- **What:** sends HTTP requests to an Express app in tests without opening a real port.
- **Where:** gateway route tests.

**Testcontainers**
- **What:** starts real services (Redis now; Postgres, OpenSearch later) in Docker from inside a test, on a free random port, and removes them when the tests end.
- **Gap it fills:** unit tests fake the outside world, so they cannot prove that the code works with the real thing: the real protocol, real errors, real reconnects. A shared database or Redis that every test run uses leaves data behind and breaks when two runs overlap. Each Testcontainers run gets its own fresh container.
- **Where:** files ending in `.integration.spec.ts`, run by each project's `test-integration` target (`vitest.integration.config.mts`): `npm run test:integration`, and the `integration` job in CI. Used by `libs/redis` (commands, the connection name, an outage and recovery) and the gateway's rate limiting (a count shared by two instances, a faked `X-Forwarded-For`, fail open and closed, a Redis restart), and the gateway's tracing (the real process started with `--import` against Redis and Jaeger: spans flushed on `SIGTERM`, log lines linked to traces, Redis spans without keys, no probe traces, tracing off), and `libs/observability` (the tail-sampling rules of `docker/jaeger/config.yaml`, against two Jaegers at 0% and 100%). Needs Docker running; `npm test` does not.
- **Shared helpers:** `libs/integration-test-helpers` (`@blog/integration-test-helpers`) starts, stops and restarts the Redis container the same way for every project: `startRedis()`, `stopRedis(container, redis)`, `restartRedis(port, redis)`, and for Jaeger `startJaeger({ samplePercent })` (with the repo's config file, as compose runs it), `otlpEndpoint(jaeger)` and `findSpans(jaeger, query)`, and for Cognito `startFloci()` (with the repo's start script, as compose runs it), `flociEndpoint(floci)` and `latestEmailCode(floci, address)`. The stop and restart helpers wait for the Redis client's own `error` and `ready` events, so a test continues only once the client has really noticed the outage or the recovery. The test files themselves stay beside the code they test. The lib is tagged `type:testing` and imports none of our libs, so it can never form a loop with the libs that use it. A helper that needs no Docker stays in its own lib's `testing` entry point instead (`@blog/observability/testing`).
- **Pitfall: an import from a spec still changes the build.** `nx sync` adds a TypeScript reference for every project a project imports, spec files included, to its `tsconfig.lib.json`. So a project whose specs use the helpers (`libs/redis`, the gateway) references the helpers lib, and `tsc --build` in its Dockerfile needs that lib's files. The gateway image copies `libs/integration-test-helpers/` in its build stage for that, and the final image still contains none of it, Testcontainers included. Lint keeps it that way: `@nx/dependency-checks` fails if production code imports the helpers.
- **Cleanup:** a small extra container, Ryuk, watches the test process and removes every container it started, even if the tests crash. So `docker ps` is empty after a run.
- **Pitfall: a restart changes the port.** `container.restart()` maps the container to a new random host port, so a client still pointing at the old one never reconnects. The outage test stops the container and starts a new one on the same host port instead.
- **Pitfall: slow first start.** The first run pulls the image, which can take longer than a normal test timeout. The integration config gives hooks 120 s and tests 30 s.

**Spies (`vi.spyOn`) and when to use them** (testing practice)
- **What:** `vi.spyOn(object, 'method')` swaps a method on an existing object for a wrapper that records every call (how often, with which arguments). By default it still calls the real method. Adding `.mockImplementation(...)` replaces the real method too, for example to silence it.
- **When to use one:**
  - **The behaviour has no other visible result.** The only proof that something happened is that some function was called, and you cannot hand the code a fake of your own instead. Example: code that must call a third-party library's `close()` on shutdown.
  - **Something prints noise you cannot turn off.** The same spy with `.mockImplementation(() => undefined)` keeps a stack trace out of the test output, so a real failure is not lost among fake ones.
  - **Code reads something the test cannot control,** such as the clock or randomness. Prefer the purpose-built tools first: `vi.useFakeTimers()` / `vi.setSystemTime()` for time.
- **When not to use one:**
  - **When the result can be checked directly.** Check the HTTP response, the returned value or the captured log line (`captureLogger()`), not "function X was called". A test of the result keeps passing after a refactor that keeps the behaviour; a test of the calls breaks.
  - **On our own internals.** Spying on our own service function inside our own module tests how the code is written, not what it does. If a test needs to replace a dependency (a repository, a Redis client), pass a fake one in: our services take their dependencies as arguments (`createXxx({ deps })`), so no spy is needed.
- **Real case from this repo:** the error handler test first spied on `console.error` to prove an error was handed on to Express's default handler. It passed locally and failed in CI: Express skips that `console.error` when `NODE_ENV` is `test`. Vitest sets `test` when nothing else does (CI), but locally Nx loads `NODE_ENV=development` from `.env`. The test was checking a side effect of someone else's code, and that code's behaviour depended on the environment. The fix needed no spy: the test registers one more error handler after ours and checks what it receives (`error-handler.spec.ts`). Prefer such a stand-in that the test owns over spying on a global.
- **What goes wrong:** a spy changes a shared object (`console` is the same object for every test in the file). If it is not restored, the next tests run with the replaced method: here, `console.error` would stay silent, and a later test's real error would never be printed. Always restore it with `spy.mockRestore()` at the end, or with `vi.restoreAllMocks()` in an `afterEach`.

**ESLint + typescript-eslint**
- **What:** static analysis for bugs and bad patterns.
- **Gap it fills:** the compiler checks types, not intent. ESLint enforces project rules the compiler cannot, for example that only `libs/config` reads `process.env`.
- **Where:** `npm run lint`, and in CI.
- **A rule worth knowing: `preserve-caught-error`** (on since ESLint 10). When you catch an error and throw a new one, pass the old one on: `new Error('...', { cause: error })`. Without it, the log shows only the new error, and what really went wrong is lost.
- **Two rules against forgotten promises: `no-floating-promises` and `no-misused-promises`.** TypeScript accepts a call to an async function without `await`. The code then goes on before the work is done, and an error in it is caught by nobody, which stops the whole service. The first rule finds the forgotten `await`. The second finds a promise in a place that can't wait for it: as a condition (`if (promise)` is always true), or an async function given to `forEach` or `setInterval`.
  - **On purpose:** `void doWork()` says "I don't wait for this". It only silences the rule and catches no error, so `doWork` must handle its own.
  - **Limit:** a promise stored in a variable that is never awaited (`const result = save();`) is not reported. TypeScript catches most of these.
  - **Loops with `await`, and what the rules miss:** [learning/async-loops.md](learning/async-loops.md).
  - **Price:** both rules need the types of the code ("typed linting"), so ESLint loads the TypeScript project first. Linting the whole repo without the cache went from about 3 to about 6 seconds.
- **Pitfall: `@eslint/js` must be installed separately.** It holds ESLint's recommended rules, and Nx's plugin needs it. ESLint 9 brought it along, ESLint 10 does not, and every Nx command then fails with `Cannot find module '@eslint/js'`. Nothing in our code imports it, so it looks unused in `package.json`: don't remove it.

**eslint-plugin-import-x**
- **What:** an ESLint plugin with rules about imports. We use one: `no-cycle`, which forbids circular imports (file A imports B, and B imports A, directly or through other files).
- **Gap it fills:** Nx's `enforce-module-boundaries` already refuses circles between two libs, but says nothing about two files of the same lib. TypeScript accepts them too. At runtime one file then runs before the other is ready, and you get `Cannot access 'x' before initialization`.
- **Pitfall:** by default it reads only `.js` files and silently skips `.ts`. Without the setting `import-x/extensions: ['.ts']` the rule is on and never reports anything. Always try a new lint rule on code that should fail.
- **Where:** the root `eslint.config.mjs`, so in `npm run lint` and in CI.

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
- **What:** runs the checks on every PR: format, lint, typecheck, build, tests with coverage, the coverage gate, integration tests (their own job, with Docker for Testcontainers), Sonar, CodeQL, the PR title check (Conventional Commits) and the PR source check (only `development` and `hotfix/*` into `main`).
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
- **Where:** the counts of the rate limits (`apps/gateway/src/rate-limit/`) and the session store (`apps/gateway/src/session/`, ADR 0027). Login stores a session, logout deletes it.
- **Pitfall: a deleted key comes back.** `SET` and `HSET` create a key that doesn't exist. A request that is still running during a logout could store the session again. So the store extends a session with `EXPIRE`, which only changes a key that exists.
- **Pitfall: `DEL` with a wrong key gives no error.** It answers `0` and goes on. Passing the session hash instead of the full key (`session:<hash>`) would log nobody out, and nothing would show it. A test checks the exact keys.
- **Pitfall: whoever reads Redis reads everything in it.** Sessions contain Cognito tokens, so they are encrypted before they are stored (AES-256-GCM from Node's own `node:crypto`, no extra package).
- **Commands and how they map to node-redis:** [learning/redis.md](learning/redis.md).

**node-redis (`@redis/client`)**
- **What:** the Node client for Redis: opens the connection, sends commands (`client.set(...)`, `client.get(...)`) and reconnects by itself after an outage.
- **Gap it fills:** Redis speaks its own protocol over TCP, not HTTP. The client turns it into promise-returning methods with TypeScript types. We depend on `@redis/client`, the core of the `redis` package, without the modules (JSON, search, time series) we never load. ADR 0017.
- **Where:** `libs/redis`. Services never call `createClient` themselves: `createRedisClient` sets the shared behaviour (fail fast, logging), and `connectWithin` waits for Redis only briefly at startup. The gateway is the first user (`main.ts`).
- **Pitfall: no `'error'` listener kills the process.** The client is a Node EventEmitter and emits `'error'` on every failed connection attempt. With no listener, Node throws it, and one Redis restart crashes the service. The factory always adds one.
- **Pitfall: the offline queue hangs requests.** By default a command sent while disconnected waits in memory until Redis is back. During an outage every request that touches Redis hangs, and memory grows. We turn it off (`disableOfflineQueue: true`), so commands fail at once with `ClientOfflineError`.
- **Pitfall: `connect()` does not give up.** It keeps retrying until Redis answers, so `await client.connect()` at startup blocks the service forever while Redis is down. `connectWithin` races it against a timer.
- **Pitfall: two different "offline" errors.** A client that was never connected rejects every command with `ClientClosedError`; one that is connected but lost Redis rejects with `ClientOfflineError`. A test that never calls `connect()` passes for the wrong reason. Ours makes a real, failing connection attempt first.
- **Pitfall: one error log per retry.** The client fails again every 2 s during an outage. Logging each one at `error` floods the logs and Sentry, so only the first one of an outage is an `error`.
- **Pitfall: eviction deletes sessions.** ElastiCache's default `maxmemory-policy` is `volatile-lru`, which deletes keys with a TTL when memory is full: users are logged out and rate limits reset, with no error. Ours must be `noeviction` (ADR 0017).
- **Pitfall: the password is in the URL.** `REDIS_URL` holds it, so the URL is never logged, and the config error for a bad value does not print it. Node's `--env-file` does not expand `${VAR}`, so `.env` repeats the password instead of referring to `REDIS_PASSWORD`; Compose does expand it in `compose.yaml`.

**Floci**
- **What:** local emulator for the AWS services (Cognito, S3, SNS, SQS, DynamoDB, SES, Lambda) on one port.
- **Gap it fills:** the app talks to AWS through the SDK. Floci lets that same code run locally with no account and no cost, by changing only the endpoint. ADR 0003.
- **Where:** the `floci` service in `compose.yaml`, and the integration tests (`startFloci`). Both run `docker/floci/ready.d/01-cognito.sh`, which creates the user pool and the admin. ADR 0025.
- **Pitfall: data in memory.** By default, every registered user is gone after a restart. Compose sets `FLOCI_STORAGE_MODE: persistent` and keeps the data in a volume. The tests keep the default, because they want to start empty.
- **Pitfall: an imitation is not the real thing.** Its answers can differ from AWS in small ways, and it does not show missing permissions. M16 checks the security-relevant parts on real AWS.

**Amazon Cognito** (M5)
- **What:** AWS's service for user accounts. It keeps the users and their passwords, emails the sign-up and reset codes, checks logins and gives out signed tokens (JWTs). The users live in a *user pool*. An *app client* is the entry in that pool that allows one application, here our gateway, to use it. A walkthrough is in [learning/auth.md](learning/auth.md).
- **Gap it fills:** storing passwords safely, confirming emails and resetting passwords are easy to get wrong, and a mistake exposes every user. Cognito does this part, so our database never holds a password. What it does not do is the browser session: our cookies, CSRF protection and "log out everywhere" are the gateway's work, with Redis.
- **Where:** locally, Floci plays Cognito (ADR 0025). Only the gateway talks to it. `local-cognito.integration.spec.ts` checks the behaviour we rely on.
- **Pitfall: `SECRET_HASH`.** Our app client has a secret, so register, login and refresh calls need a hash made from the username, the client id and the secret. For a refresh, the username is the user's id, not the email. A wrong hash gives the same error name as a wrong password (`NotAuthorizedException`), so without a check, a wrong secret in the config would look as if every user mistyped their password. Only the error's message tells the two apart. `cognito.ts` looks at it and answers 500, so we find out. Logout (`RevokeToken`) is different: it wants the secret itself, not a hash.
- **Pitfall: the ID token is only encoded.** Anyone can read a JWT, and anyone can write one. The signature shows whether it is real. The gateway skips that check only because it gets the token straight from Cognito, in the answer to its own login call (ADR 0028).
- **Pitfall: some answers reveal who has an account.** `PreventUserExistenceErrors` makes the login error the same for a wrong password and an unknown email. In Floci, "forgot password" and the login of an unconfirmed user still give it away, so the gateway must hide the difference itself.
- **Pitfall: a password change does not end other logins.** In Floci, a refresh token from before the change keeps working. So the gateway has to end the user's other sessions.

**Mailpit** (M5)
- **What:** a fake mailbox for development. It accepts every email, shows it on a web page and delivers nothing.
- **Gap it fills:** Floci can send emails, but has no inbox for people to read them in. With Mailpit you can register with an address that doesn't exist and still read the code, and no test email can ever reach a real person.
- **Where:** the `mailpit` service in `compose.yaml`, at http://localhost:8025. Floci hands it the emails over SMTP. The integration tests don't need it: they read the codes from Floci itself (`latestEmailCode`). On AWS, SES sends the real emails.
- **Pitfall: the emails are gone when it stops.** If you restart it before reading a code, ask for a new one.

**nginx**
- **What:** reverse proxy, the single HTTPS entry point at `https://localhost`.
- **Gap it fills:** the Angular SSR server and the gateway are two servers, and the browser must see one origin for the session cookie. nginx routes `/api/*` to the gateway and everything else to Angular. It is the local stand-in for CloudFront + ALB on AWS. ADR 0009.

**mkcert**
- **What:** creates a local certificate authority and a `localhost` certificate that this machine trusts.
- **Why:** session cookies need HTTPS (`Secure`, `__Host-`), so auth is tested locally the same way it runs in prod. `npm run certs`.

## Observability

**pino**
- **What:** the logger. It turns `logger.info({ postId }, 'post created')` into one JSON line, with levels (`info`, `warn`, `error`, ...), redaction of secrets, extra fields on every line (`service`, `hostname`, `correlationId`) and a choice of where lines go (stdout, or pretty output locally).
- **Gap it fills:** `console.log` writes free text with no level, no request context and no protection against secrets. Free text cannot be searched by field (`service = gateway AND level = error`), and a password passed to it is printed as is. pino writes JSON that log systems can search, and is one of the fastest Node loggers, so logging does not slow down requests.
- **Where:** `libs/observability`, `logging/logger.ts` (`createLogger()`). Every service creates one logger at startup and passes it to whatever needs it. Secrets are hidden in two layers (a deep scrubber and `redact` paths), explained in the comments there.
- **Pitfall: pino writes into the object `mixin` returns.** The `mixin` adds fields to every line (`correlationId`, `traceId`, `spanId`). pino merges the line's own fields into the returned object (`Object.assign(mixinResult, fields)`), so a shared object would carry one line's fields into the next, and a frozen one throws "object is not extensible" on `logger.info({ port }, ...)`. Return a new object on every call.

**pino-http**
- **What:** Express middleware built on top of pino that writes one line per HTTP request, by itself, when the response has been sent: method, URL, status code and how long it took.
- **Gap it fills:** without it, every route would have to log its own request, and some would forget. It also picks the level from the status (`error` for 5xx, `warn` for 4xx), so problems stand out.
- **Where:** `libs/observability`, `logging/request-logger.ts` (`requestLogger(logger)`), registered once in each HTTP service, right after the correlation middleware.

**pino and pino-http side by side**

|                     | pino                                                                                                        | pino-http                                                                |
| ------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| What it is          | The logger: turns `logger.info(...)` into a JSON line, with levels, redaction, `mixin` and destinations       | A middleware built on top of pino                                        |
| When it writes      | Only when your code calls it                                                                                | By itself, once per request, when the response is sent                  |
| What it knows       | Nothing about HTTP                                                                                          | Requests and responses: method, URL, status, duration, errors            |
| Who uses it         | Every file that wants to log something (services, repositories, startup, shutdown)                          | Registered once in the gateway's middleware chain                        |
| Where it lives here | `logging/logger.ts`, `createLogger()`                                                                       | `logging/request-logger.ts`, `requestLogger(logger)`                     |

- **How they fit together:** pino-http has no logger of its own. It is handed ours (`requestLogger(logger)`) and writes through it, so its line gets the same redaction, `service`, `hostname` and `correlationId` as every other line. pino-http adds only the HTTP part: the moment to write (response finished), the duration (`responseTime`), the level by status, and `req.id`.
- **An analogy:** pino is the pen. pino-http is the receptionist who writes one entry in the visitor book for every visitor, using that same pen.
- **A pino-http feature we do not use:** it also puts a logger on every request, `req.log`. We do not rely on it. Services get the logger passed in, and the correlation id comes from the async context, so code deep in a service never needs `req`.

**OpenTelemetry (OTel)**
- **What:** the standard for tracing. It records each step of a request (the request itself, each middleware, each Redis command, later each gRPC call) as a span with a start, an end and attributes, and links the spans of every service into one trace. The SDK patches libraries when they load, so our code creates no spans by hand. Spans are sent as OTLP, the protocol every tracing backend accepts. ADR 0019.
- **Gap it fills:** logs say what happened in one service, line by line. A trace shows one request as a timeline across services, so you see where the time went and which call failed. The correlation id links log lines, but it can't show timing or a waterfall.
- **Where:** `libs/observability`, entry point `@blog/observability/tracing` (`startTracing`). Each service has `apps/<name>/src/instrumentation.ts`, which Node loads with `--import` before the app. The logger adds `traceId` and `spanId` to lines written inside a span, and the correlation middleware puts `blog.correlation_id` on the request span. On only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set. The packages, and what their version numbers mean: [learning/opentelemetry.md](learning/opentelemetry.md#the-npm-packages-we-use).
- **Pitfall: no `--import`, no traces, no error.** The SDK can only patch modules loaded after it starts, and every `import` at the top of `main.ts` loads before `main.ts` runs. So the SDK starts from its own file, preloaded with `--import`, in all three start commands: `nx serve`, the Dockerfile's `CMD` and `.vscode/launch.json`. One forgotten place looks like a working service that sends nothing.
- **Pitfall: ESM needs a loader hook.** Without one, `import express` is never patched: no Express spans, and the request span is a bare `GET`. Use `import-in-the-middle/register-hooks.mjs` (`module.registerHooks`, Node 24.11.1 or newer). OTel's own `hook.mjs` uses `module.register`, which Node has deprecated.
- **Pitfall: the SDK also starts metrics and logs exporters.** By default `NodeSDK` sets them up too, reads `OTEL_EXPORTER_OTLP_ENDPOINT` from the environment, and posts to `/v1/metrics` and `/v1/logs`. Jaeger answers 404. We pass `metricReaders: []` and `logRecordProcessors: []`.
- **Pitfall: failed sends are dropped without a word.** A wrong URL or a stopped Jaeger gives no log line and no error; the spans are just gone. To check tracing, look for the trace in Jaeger, not in the logs.
- **Pitfall: Redis keys end up in spans.** By default the Redis span records the whole command, keys included (`GET session:<id>`), and everyone with Jaeger access reads traces. Our `dbStatementSerializer` keeps the command name only.
- **Pitfall: the default timeouts outlast the shutdown.** With a receiver that doesn't answer, the batch processor waits up to 30 s, and the 10 s shutdown deadline kills the process first, losing the last spans anyway. Both timeouts are set to 2 s.
- **Pitfall: renamed packages and changed constructors.** In 3.x `@opentelemetry/sdk-trace-base` became `@opentelemetry/sdk-trace`, `BasicTracerProvider` became `TracerProvider`, and both `BatchSpanProcessor` and `SimpleSpanProcessor` take one options object, `{ exporter, ... }`. Most examples online show the 2.x form `(exporter, options)`, which fails the typecheck and crashes on the first send (`Cannot read properties of undefined`). Installing the old `sdk-trace-base` next to the new packages also asks for an older `@opentelemetry/api` than `sdk-node` accepts, and npm refuses the install.
- **Pitfall: the versions must match `sdk-node`.** It pins `@opentelemetry/core` and `@opentelemetry/sdk-trace` exactly and accepts one minor of `@opentelemetry/api`. Ours are pinned to the same, and Dependabot updates every `@opentelemetry/*` package in one PR.
- **Pitfall: an `exports` entry that is wrong only in the image.** Locally, `--conditions=@blog/source` makes `@blog/observability/tracing` resolve to the `.ts` source. The image runs the compiled `dist/` files, which only the `default` path points to. A wrong `dist` path passes every local check and fails only at the container's start. `npm run stack` catches it.
- **Pitfall: the active span in a middleware is the middleware's own.** The Express instrumentation wraps each middleware in a span, so `trace.getActiveSpan()` there is not the request. `getRPCMetadata(context.active())?.span` is the request's top span, the one the HTTP instrumentation created.
- **Pitfall: `closeFn: sdk.shutdown` loses `this`.** Passing the method on its own detaches it from the SDK object, and every stop throws a `TypeError`. Write `() => sdk.shutdown()`.
- **Pitfall: unit tests need a context manager.** Without the SDK, `context.with(...)` runs the function but makes nothing active. Specs that test span or context code register `AsyncLocalStorageContextManager` in a `beforeAll`.
- **Pitfall: one global tracer provider per process.** `startTracing` registers its provider globally, and a second registration in the same process is ignored without a word (it returns `false`, and only OpenTelemetry's internal `diag` logger, off by default, would mention it): its spans go nowhere. A test that needs two receivers (the tail-sampling spec sends to two Jaegers) builds its own `TracerProvider` per receiver and never calls `.register()`.

**Jaeger**
- **What:** stores traces and shows them: a search by service, operation or attribute, and a waterfall of one trace's spans. Version 2 is built on the OpenTelemetry Collector and receives OTLP itself. It also decides which traces to keep (tail sampling, ADR 0020): every 5xx, every trace over 500 ms, and `TRACE_SAMPLE_PERCENT` of the rest (100 in `npm run dev`, 10 in `npm run stack`).
- **Gap it fills:** OpenTelemetry only creates and sends spans; something must receive and display them. Locally that is Jaeger, in one container. In production any OTLP backend can take its place, with only the endpoint changed. ADR 0019. Sampling in Jaeger, not in the SDK, because only after a trace has finished is it known whether it failed or was slow.
- **Where:** the `jaeger` service in `compose.yaml`, started by `npm run infra:up`, with its config in `docker/jaeger/config.yaml`. UI at http://localhost:16686; spans arrive on port 4318. Search for one request with Tags `blog.correlation_id=<X-Request-Id>`. The integration tests start their own Jaeger with the same config file through Testcontainers (`startJaeger`, `findSpans`); `libs/observability` tests the sampling rules themselves.
- **Pitfall: memory only.** Restarting the container empties it, and so does switching between `npm run stack` and `npm run dev` (compose recreates it with the other `TRACE_SAMPLE_PERCENT`). Fine for local work, never for production.
- **Pitfall: a trace appears only after the sampling decision.** Jaeger holds a trace's spans until about 1 s after its root span arrived (at most 5 s), and the service's batch processor adds up to 5 s before that. So a request shows up in the UI 1 to 6 s later. In tests, `findSpans` asks again for up to 10 s, which is also how long a search for a dropped trace takes to return nothing.
- **Pitfall: `--config` replaces the built-in config.** It is not merged with it, so the file must declare the receiver, the storage and the UI too, not only the sampler. Forget the storage and Jaeger starts with nothing for the UI to read.
- **Pitfall: `jaeger validate` misses misspelled policy blocks.** A policy whose settings block is misspelled (`probalistic:` under `type: probabilistic`) passes validation and runs with no settings, which for a share means 0%: every normal trace silently disappears. Validation checks the shape, not every name. The 100% integration test catches it.
- **Pitfall: the config is read only at startup.** Editing `docker/jaeger/config.yaml` changes nothing until `docker compose restart jaeger`.
- **Pitfall: "error" can't be the span status.** The Express instrumentation marks a middleware span `ERROR` whenever it calls `next(err)`, which every 404, 400 and 401 does, and a Redis span is `ERROR` on a harmless `NOSCRIPT` retry. A rule on span status keeps every 4xx, so a bot scanning random URLs fills the store. Our rule reads `http.response.status_code` 500 to 599, as a number: a string value would not match `numeric_attribute`.
- **Pitfall: Jaeger traces itself.** By default it sends its own spans to `localhost:4317` inside its container, where nothing listens, and its log fills with "connection refused". `OTEL_TRACES_SAMPLER=always_off` on the container turns that off; our services' spans are not affected.
- **Pitfall: one trace, one Jaeger.** Tail sampling needs every span of a trace in the same instance. With several instances (later, in Kubernetes) a first layer of Collectors with the load-balancing exporter routes spans by trace id; with one instance nothing is needed.

**Sentry** (M4, error reporting PR)
- **What:** a hosted service that collects unexpected errors: it groups repeats of the same bug into one issue with a count, shows the stack trace and tags, and can email an alert. The SDK is `@sentry/node`; we send errors only, never traces or logs. ADR 0021, and a walkthrough in [learning/sentry.md](learning/sentry.md).
- **Gap it fills:** the logs record every error, but nobody reads them until something is already known to be wrong. Sentry turns "one line among thousands" into "a new issue, seen 40 times since 10:02", and links it to the request (`correlationId` tag) and its trace in Jaeger (trace id). Jaeger shows how a request went; Sentry says that something broke.
- **Where:** `libs/observability`, entry point `@blog/observability/error-reporting` (`startErrorReporting`). `main.ts` starts it when `SENTRY_DSN` is set and hands it to two places: the error handler (`reportError`, every 5xx) and the crash handlers (every crash). It is closed on shutdown. `SENTRY_ENVIRONMENT` (`local`, `dev`, `prod`) tells environments apart.
- **Pitfall: `integrations` adds to the defaults, it does not replace them.** Passing a list still loads about 30 default integrations next to it. Among them: `Http` (request bodies and headers), `ContextLines` (sends the source code around every frame: a test saw a password from a fixture in `pre_context`), `LocalVariables` and `OnUncaughtException` (its own crash listener). Only `defaultIntegrations: false` makes the list the whole list.
- **Pitfall: `dataCollection` collects everything when unset.** In v11 it decides what goes into an event (request bodies, cookies, local variables). We set every part of it off; `beforeSend` then runs the event through the same secret scrubbing as the logs, as a second lock.
- **Pitfall: `report` only queues.** The event is sent in the background, so a process that exits right after `captureException` loses it, and the crash, the error you want most, is the one that never arrives. The crash handler calls `close(2000)` and exits after it. `close` answers `false` when the time ran out; the shutdown turns that into a failed resource, so lost reports show in the log.
- **Pitfall: Sentry's own OpenTelemetry setup.** With `enableOpenTelemetrySetup: true` (off by default in v11) Sentry registers its own tracer provider, which would compete with ours (one global provider per process). We leave it off and use only `openTelemetryIntegration()`, which reads the active span to attach the trace id.
- **Pitfall: stack traces name the compiled `.js` in the image.** Locally Node runs the `.ts` files, so Sentry shows `src/app.ts:209`. The image runs `dist/*.js`, and without source maps Sentry shows `dist/app.js` and the compiled line. `sourceMap: true` in `tsconfig.base.json` plus `--enable-source-maps` in the Dockerfile's `CMD` fixes it, without uploading anything.
- **Pitfall: tag values.** A tag with the value `undefined` is dropped on the way (JSON leaves it out), but an empty string is sent as an empty tag. `report` adds `correlationId` only when there is one.
- **Pitfall: an empty `SENTRY_DSN` from compose.** `SENTRY_DSN: ${SENTRY_DSN:-}` would hand the container an empty string, which the config refuses (an empty value is not a URL). `SENTRY_DSN:` with no value passes the variable through only if it is set in `.env` or the shell, and leaves it unset otherwise.
- **Pitfall: a client must not be able to make a 500.** Every 5xx is a report, and the free plan has 5,000 a month. A bad header or URL that ended as a 500 would let anyone spend the quota with `curl`, and real errors would be dropped for the rest of the month. The error handler answers every client error with a 4xx (ADR 0013).
- **Pitfall: the EU region.** An EU account sends to `o<org>.ingest.de.sentry.io`. The DSN carries the right host, so it must be copied as Sentry shows it.
- **Testing without a Sentry account:** `Sentry.createTransport` builds a fake transport that collects each envelope instead of sending it. An envelope is three lines of JSON, and the event is the third.

## Production patterns

**Errors as `problem+json` (RFC 9457)** (M4, errors PR)
- **What:** a standard JSON shape for HTTP errors, sent with the content type `application/problem+json`:
  ```json
  {
    "type": "https://github.com/mmart1n/blog-backend/blob/main/docs/errors.md#post_not_found",
    "title": "Post not found",
    "status": 404,
    "detail": "No post with slug 'foo'.",
    "code": "POST_NOT_FOUND",
    "instance": "urn:uuid:0199a8f2-7c41-7e3a-9b1d-4f6e2a8c5d10"
  }
  ```
  `type`, `title`, `status`, `detail` and `instance` come from the RFC. `code` is our own extension, and it is stable: the FE branches on `code`, never on the message text, because messages are translated (`Accept-Language`, EN and BG). `type` links to the code's section in [errors.md](errors.md), and `instance` is the request's correlation id, so a reported error leads straight to its log lines (ADR 0012).
- **The error middleware:** Express treats a middleware with four arguments `(err, req, res, next)` as an error handler. It is registered last, so every thrown error or `next(err)` ends up there. An `AppError` becomes its matching problem response. Anything unexpected becomes a generic `500 INTERNAL_ERROR`: the real error is logged on the server, and the client never sees a stack trace.
- **Gap it fills:** without one place that builds errors, every route invents its own shape, the FE needs a special case per endpoint, and a forgotten `try/catch` leaks a stack trace (which tells an attacker file paths and library versions).
- **Where:** codes and the zod schema in `libs/contracts` (`errors/`); `AppError`, `errorHandler()` and `notFoundHandler()` in `libs/http`, registered last in each HTTP service.

**Strict request validation and mass assignment** (M4, validation PR)
- **What:** every body, query and path value is checked against a zod schema before a controller uses it, with `parseRequest(req, { body, query, params })` from `libs/http`. It returns the values parsed and typed, or answers `400 VALIDATION_FAILED` listing every wrong field (`docs/errors.md`), with messages in EN or BG.
- **The attack it stops, mass assignment:** a client adds fields the form never had, `{ "title": "Hi", "role": "admin", "authorId": "someone-else" }`, hoping the server copies the whole body into the database. With a loose schema (`z.object`), unknown fields are dropped silently, and the danger comes back as soon as someone spreads `req.body` into a query. Strict schemas (`z.strictObject`) refuse them, so the client learns at once, and nothing unexpected gets past the edge (ADR 0006).
- **Rules every schema follows:** `z.strictObject`, not `z.object`. For numbers in the query or path, `z.coerce.number()`: those values are always strings (`?page=2` is `'2'`).
- **Why a function and not a middleware:** in Express 5, `req.query` is a read-only getter. The common Express 4 pattern, a middleware that replaces `req.query` with the parsed version, throws there. A function also returns the exact type of each schema's output, where a middleware would hand the data over through `req` and lose the type.
- **Translated messages, mostly without our own strings:** zod 4 ships messages in many languages, Bulgarian included. `parseRequest` passes the one for the request's language to each parse. Not `z.config()`, which sets it for the whole process, while requests in different languages run at the same time.
- **Trap: a text in the schema beats the translated one.** With `.regex(/[A-Z]/, 'Add an uppercase letter')`, everyone gets English. So where zod's text would not help a user, the schema holds only a key, `validationText('password.uppercase')`, and `parseRequest` replaces it with our text in the right language.
- **Where:** `libs/http`, `validation/parse-request.ts`; our own texts in `validation/validation-texts.ts`. Shapes of the `errors` list in `libs/contracts`, ADR 0013.

**JSON body size limit** (M4, validation PR)
- **What:** `express.json({ limit: '100kb' })` in the gateway. A bigger body gets `413 PAYLOAD_TOO_LARGE`, malformed JSON gets `400 MALFORMED_JSON`, an unknown `Content-Encoding` or `charset` gets `415`, and any other body the parser refuses gets `BAD_REQUEST` at the parser's 4xx.
- **What goes wrong without it:** the parser reads the whole body into memory before anything else runs. With no cap, a few requests with huge bodies use up the server's memory, a cheap denial of service. With the cap, it stops reading at 100 KB.
- **The trap:** the parser's errors reach the error handler as plain errors with a `type` (`entity.parse.failed`, `entity.too.large`). An error handler that does not know them answers 500, although the client sent the bad body. Ours maps them to their 4xx, and never sends the parser's message back: for bad JSON it quotes the client's input.
- **The second trap, the errors you did not think of:** mapping the two famous types is not enough. `Content-Encoding: bogus`, `charset=bogus`, a body cut off halfway, a wrong `Content-Length` and a gzip body that does not unpack are all the client's fault too, and each has its own `type` or none at all (the gzip one). Unmapped, each is a 500, and with error reporting a client can produce Sentry reports at will with one header and use up the monthly quota. So after the table of known types comes a fallback: an error with a `status` from 400 to 499 **and** `expose: true` keeps its 4xx as `BAD_REQUEST`. `expose` is set by the `http-errors` package, which the parser uses to build every error: `true` for every 4xx, `false` for every 5xx. Checking `status` alone is not safe: another library's error may carry `status: 400` for its own reasons, and our failure would then hide as the client's.
- **The same trap outside the body parser, Express's router:** it decodes every route parameter (`:slug`) with `decodeURIComponent`, and a broken `%` escape (`/posts/%E0%A4%A`) throws a `URIError` with `status: 400` but no `expose`, so the fallback does not catch it. Any visitor could produce a 500 by typing a bad URL. Our error handler names this one case (`URIError` and `status: 400`) and answers `400 MALFORMED_URL`; a `URIError` from our own code has no `status` and stays a 500.
- **Where:** registered in `apps/gateway/src/app.ts`, after the correlation and logging middleware so rejected bodies are logged with an id; mapped in `libs/http`, `errors/error-handler.ts`.

**CORS and the `Origin` check, and why WebSockets need the check** (M4, edge security PR; M13)
- **Two different jobs:** CORS decides which *other* sites may **read** our responses in a browser. The `Origin` check (`requireAllowedOrigin` in `libs/http`) decides who may **send** a write at all. CORS never stops a request from being sent, so it is no defence against CSRF; the `Origin` check is.
- **How the `Origin` check decides:** browsers add `Origin` to writes, naming the site that made them, and a page cannot change it. A write (`POST`, `PUT`, `PATCH`, `DELETE`, and any method not on the safe list `GET`, `HEAD`, `OPTIONS`) passes only if its `Origin` is exactly on the allowlist (`PUBLIC_ORIGIN` plus `CORS_ALLOWED_ORIGINS`); otherwise `403 ORIGIN_NOT_ALLOWED`. Exact match, because "starts with" lets `https://localhost.evil.com` through. A missing header is refused too (ADR 0015), so Postman and curl need `Origin: https://localhost` on writes. An empty list refuses every write: the check fails closed, so a config mistake is loud instead of a silent hole. It also covers login CSRF, where there is no session yet for the M5 token check to protect.
- **Where each one lives:** CORS only in the gateway, because it is the only service that answers HTTP requests from browsers.
- **How CORS works:** a browser shows a page a response from another origin only if the response names that origin in `Access-Control-Allow-Origin`. Before some requests (a JSON body, a custom header) it first sends a preflight `OPTIONS` asking "may I?". A site not on the list is not refused with an error: it gets no CORS headers, and its browser hides the answer. Our own FE is on the same origin as the API, so CORS never applies to it; the list (`CORS_ALLOWED_ORIGINS`, empty by default) is only for other sites.
- **The gateway's settings (the `cors` package):**
  - **The list is passed as an array,** so `cors` echoes back the one matching origin and adds `Vary: Origin`. A joined string would be sent as is on every response: invalid with two origins (the header may name only one), and with one origin it would name that site even in answers to every other site.
  - **Credentials on,** so cookies work cross-origin (the M5 session). Browsers refuse cookies together with `Access-Control-Allow-Origin: *` ("any site may read the logged-in user's data"), which is why the list is always explicit.
  - **`X-Request-Id` exposed:** a cross-origin page can only read a few basic response headers unless the server lists more, and the FE needs the correlation id for error messages.
  - **Allowed request headers listed** (`Content-Type`, `Accept-Language`, `X-CSRF-Token`) instead of allowing whatever a preflight asks for.
  - **Registered before the `Origin` check,** so its 403 also carries CORS headers and an allowed site can read the error.
- **`Vary: Origin` and caches:** a cache keeps one answer per URL unless `Vary` says otherwise. Without it, after evil.com asks first, a listed site gets the stored copy without its header, and its browser blocks the answer: listed sites break at random. `cors` appends to `Vary`, like our error handler, so `Vary: Origin, Accept-Language` survives both.
- **WebSockets are not covered by CORS at all.** `notifications` (M13) also faces browsers, but over WebSocket, and browsers do not apply CORS to WebSockets: any page on any site can open a WebSocket to any server, and the browser sends our cookies along. Without a check, a malicious page could open a connection as the logged-in visitor and receive their live notifications (cross-site WebSocket hijacking). So the handshake checks `Origin` with the same `isAllowedOrigin` function: there, the `Origin` check is the **only** protection.

**Page and cursor pagination** (M4, pagination PR)
- **What:** two ways to hand out a long list in slices.
  - **Pages** (posts): the client asks for `?page=3&pageSize=20`, the server answers with that slice and the totals, `{ data, meta: { page, pageSize, totalItems, totalPages } }`. Readers get page numbers ("page 3 of 7"), and the FE can jump to any page.
  - **Cursors** (comments): the client sends back a cursor, `?cursor=eyJpZCI6ImM0In0&limit=20`, meaning "continue after the last item you gave me". The answer is `{ data, meta: { nextCursor, hasMore } }`, with `nextCursor: null` on the last slice.
- **Why comments do not use pages:** a page number is a position, and positions move when items are added. Comments come newest first, 2 per page: page 1 shows `c5, c4`. Before the reader asks for page 2, someone posts `c6`. Page 2 is now `c4, c3`, so the reader sees `c4` twice. Deleting a comment does the opposite and one is skipped. A cursor points at an item (`c4`), not a position, so new comments cannot shift it. Cursors are also faster on big lists: "after `c4`" uses the index, while `OFFSET 10000` makes the database read and throw away 10 000 rows. Posts change rarely and are a short list, so page numbers are worth their small cost there.
- **Opaque cursors:** the cursor is the server's small object (`{ id: 'c4' }`) as JSON in base64url, so it is safe in a URL. The FE never reads or builds one, it only passes back `nextCursor`, so the server can change what is inside without breaking the FE. It is **encoded, not encrypted**: anyone can decode it, change it and send it back. That is why it is checked again on the way in (ADR 0006), and why a bad one gets a single issue with no details (`#/cursor`, "Invalid input"), so the response does not tell the client what our cursors contain.
- **Why decoding happens inside zod:** `cursorSchema(shape)` is a zod schema whose `transform` decodes the string and checks it against `shape`. Placed in the query schema given to `parseRequest`, a bad cursor gets the same `400 VALIDATION_FAILED` as any other field, in the user's language, with no code of its own. The controller gets the decoded, typed object.
- **Limits:** 20 items by default, 100 at most, for both kinds. Without a cap, `?pageSize=1000000` makes one request load the whole table.
- **Where:** query, meta and response schemas in `libs/contracts` (`pagination/`); `toPageResponse` (computes `totalPages`), `encodeCursor` and `cursorSchema` in `libs/http` (`pagination/`). ADR 0014.

**Language negotiation with `Accept-Language`** (M4, localized errors PR)
- **What:** the client lists the languages it reads, ranked by weight: `Accept-Language: bg-BG, bg;q=0.9, en;q=0.8`. `q` is a weight from 0 to 1 (1 when left out), and the server answers in the best-weighted language it has. We support `en` and `bg`; anything else gets `en`.
- **Why not parse it by hand:** a `header.split(',')[0]` gets the real cases wrong. The weight decides, not the position (`en;q=0.2, bg;q=0.9` means Bulgarian). A region matches its base language (`bg-BG` is `bg`). `q=0` means "never this one", and `*` means "anything". Express's `req.acceptsLanguages()`, built on the `negotiator` package, handles all of them, so no dependency is added.
- **Where:** `negotiateLocale(req)` in `libs/http` (`i18n/`). The supported list is `localeSchema` in `libs/contracts`, with `en` first, because a request with no header gets the first one.
- **The FE's part:** the browser fills the header from its own settings, not from the language picked on the site. The FE overwrites it with the UI's language on every API call, so the errors match the page.
- **Where the translations live:** error titles are a table typed `Record<Locale, Record<ErrorCode, string>>`. It does what a message extractor (Angular's `extract-i18n`, i18next's extractor) does elsewhere: a new code or language fails the build until every title exists, and a removed one fails it until its leftovers go. An extractor could not help here anyway: it finds keys written in code, and the handler builds the key from the error's code at runtime. Not a database: these strings change with the code, so they belong in git and in review, and an error message must not depend on a database being up. A library (likely i18next) comes with M11, when emails bring real free text.

**`Vary` and caches** (M4, localized errors PR)
- **What:** a response header listing the request headers that changed the answer. `Vary: Accept-Language` says "the same URL gives a different body per language".
- **What goes wrong without it:** caches between the server and the user (the browser cache, a CDN such as CloudFront, a proxy) store one answer per URL. A Bulgarian user fetches a URL first, the cache keeps the Bulgarian body, and every English user after them gets Bulgarian. The same happens with `Origin` for CORS responses.
- **The trap:** `res.set('Vary', 'Accept-Language')` overwrites a `Vary` that another middleware already set (CORS sets `Vary: Origin`), and that cache bug comes back silently. `res.vary('Accept-Language')` appends instead. A test protects it.

**`Retry-After`** (M4, rate limiting PR)
- **What:** a response header, sent with `429 Too Many Requests` (and `503 Service Unavailable`), saying how many seconds to wait before trying again: `Retry-After: 42`.
- **Gap it fills:** without it, a client can only guess, and the usual guess is to retry straight away, which adds load exactly when the server is refusing it. With it, the FE can show a countdown or disable the button, and well-behaved clients wait. Our own retry code (`libs/resilience`) respects it too.

**Timeouts, retries and the circuit breaker (opossum)** (M4, resilience PR; first used in M6)
- **What:** three protections around every call to another service. A timeout limits how long we wait, a retry tries again after a failure that can pass, and a circuit breaker stops calling a service that keeps failing. opossum is the breaker; the retry and the timeouts are our own code. ADR 0022, and a walkthrough in [learning/resilience.md](learning/resilience.md).
- **Gap it fills:** without them, one slow service makes everyone who calls it slow, until the whole site hangs. The server timeouts in `libs/http` don't help here: they limit how long we wait for a *client*, not for another service.
- **Where:** `libs/resilience`, `createProtectedDependency`, created once per dependency at startup.
- **Pitfall: opossum's `timeout` doesn't stop the call.** It only stops the waiting; the call keeps running and holds its connection. Its `abortController` option does stop it, but all calls share one controller, so one slow call cancels the healthy ones. We switch both off and create a new `AbortSignal` for every try.
- **Pitfall: a breaker that never opens.** It needs `volumeThreshold` calls inside its window before it decides anything. Calls per second × window in seconds must be clearly above that number in a quiet hour. Otherwise it stays closed through a full outage, and nothing warns you.
- **Pitfall: a breaker created per request.** It starts empty every time, so it never opens either.
- **Pitfall: retrying a write.** If the comment was saved and only the answer got lost, a retry saves it again. A test against a real HTTP server showed three saved copies. So a call is retried only when it is marked `idempotent`.
- **Pitfall: counting the wrong failures.** A 404 means that the service works, and a user who closes the page says nothing about it. If those counted, a healthy service would be cut off for everyone.
- **Pitfall: a fallback inside the retry.** opossum's `fallback` turns a failure into a success, so a retry around it never tries again. The fallback belongs outside, around the whole call.

**SSRF and `createSafeFetch`** (M4, safe fetch PR; first used in M12)
- **What:** SSRF (server-side request forgery) means that someone gets our server to send a request to an address they chose. The server can reach what they can't, for example Redis or the users service, so they use it as a door into our network. `createSafeFetch` returns a `fetch` that calls only the origins on a list. ADR 0023.
- **Gap it fills:** the `Origin` check and CORS protect requests that come *in*. This one protects requests that go *out*.
- **Where:** `libs/http`, `createSafeFetch`, created once at startup. ESLint forbids plain `fetch` everywhere else in production code.
- **Pitfall: redirects.** By default `fetch` follows a redirect without asking, so an allowed host can send us on to an internal address that was never checked. It even takes a custom header such as `x-api-key` along; only standard ones such as `Authorization` are removed. We refuse every redirect.
- **Pitfall: comparing text instead of the origin.** `https://api.example.com@evil.com` starts with the allowed address, but the part before the `@` is only a user name, and the request goes to `evil.com`. Compare `new URL(...).origin`, exactly.
- **Pitfall: the origin `"null"`.** `data:` and `file:` URLs have no real origin, and `new URL(...).origin` gives the *text* `"null"`. The typo `localhost:5000` (without `http://`) gives the same, so on the list it would allow every `data:` URL. `createSafeFetch` refuses such an entry at startup.
- **Pitfall: user text in the path.** The list protects the origin only. With the id `../admin`, `/users/${id}` becomes `/admin`. Check the value with zod first (an id must be a UUID), and use `encodeURIComponent` for free text. Encoding alone is not enough, because it leaves `..` as it is.
- **Pitfall: ESLint paths in a monorepo.** Nx starts ESLint inside each project, so `ignores: ['libs/http/src/...']` in the root config never matches. The path must start with `**/`, or the exception goes into the project's own config.

**Node runtime: timeouts, graceful shutdown, crash handlers** (M4, Node runtime PR)
- **What:** how long the HTTP server waits for a client (`keepAliveTimeout`, `headersTimeout`, `requestTimeout`), how a service stops on `SIGTERM`, and what it does after an error nobody caught.
- **Gap it fills:** Node's defaults are wrong for a service behind a proxy: an idle connection closed after 5s gives random `502`s, and `SIGTERM` cuts off the requests being answered.
- **Where:** [node-runtime.md](node-runtime.md) explains every signal, shutdown word and timeout, with the traps. The code is in `libs/http` and `libs/observability`.

**Trusted client IP for rate limiting** (M4, edge security and rate limiting PRs)
- **What:** the rate limiter counts requests per client IP, so it needs the real one. Behind nginx, the TCP peer is always nginx, and the real IP is in the `X-Forwarded-For` header. Express reads it according to its `trust proxy` setting.
- **What goes wrong:**
  - **`trust proxy` off:** every user shares nginx's IP, so they all share one counter. One busy user rate-limits everyone.
  - **`trust proxy = true` (trust all):** Express takes the leftmost `X-Forwarded-For` entry, which the client wrote itself. An attacker sends a new fake IP with each request, gets a fresh limit every time, and can brute-force login without limit.
- **The fix:** trust exactly the number of proxy hops we run: `TRUST_PROXY_HOPS`, passed to `app.set('trust proxy', n)` in the gateway (edge security PR). Locally that is 1, because nginx overwrites the header with the real peer address; `compose.yaml` fixes it at 1 for `npm run stack`. The hop count changes with the hosting choice at M14: a Cloudflare Tunnel or a CloudFront + ALB setup adds hops.
- **Why the default is 0:** the two mistakes are not equal. Trusting a proxy that is not there lets anyone fake their IP; not trusting one that is there only makes everyone share one counter. A forgotten setting should cause the harmless one (ADR 0015).
- **Tests:** `app.spec.ts` checks that the value reaches Express (`app.get('trust proxy')`). `rate-limiter.integration.spec.ts` checks the result against a real Redis: with 1 hop, two requests with different fake left entries but the same rightmost one share a count, and with 0 hops two completely different headers share one too, because the header is ignored.

**Loading OpenTelemetry before the app** (M4, tracing PR)
- **What:** OpenTelemetry's auto-instrumentation records a span for each request by patching `http` and `express` while they are being loaded.
- **What goes wrong:** ES module imports are hoisted, so by the time any line of `main.ts` runs, Express is already loaded. Started from there, the SDK patches nothing, and there are silently no traces: no error, just an empty Jaeger.
- **The fix:** `node --import ./instrumentation.ts main.ts`. `--import` runs the SDK, and the ESM loader hook it registers, before the app's own imports. Every way a service starts has to change: the `nx serve` target, the Dockerfile `CMD` and `scripts/dev.sh`. Because the failure is silent, a test asserts that a request produces a span.

**Correlation id and `AsyncLocalStorage`** (M4, logging PR; M6 gRPC; M10 events)
- **What:** one id per incoming request, written on every log line that request causes, in every service it reaches. Searching the logs for that id shows the whole story of one request, even with hundreds of requests mixed together:
  ```
  {"msg":"post created","correlationId":"01938a7c-…","service":"gateway",…}
  {"msg":"cache miss","correlationId":"01938a7c-…","service":"blog",…}
  ```
- **Which lines carry it:** pino writes a line only when code calls it. Request logging (pino-http) adds one automatic line per request when the response is finished, with method, URL, status and duration. Everything else is logged on purpose (`logger.warn('cache miss')`). Both kinds carry the id.

*Why `AsyncLocalStorage`*
- **The problem:** Node runs all requests on one thread, taking turns. While request A waits for the database, Node works on request B. A global variable cannot hold "the current request's id":
  ```
  let currentId;                           // shared by everyone
  A: currentId = 'A'; await db.query()     ── A waits ──┐
  B: currentId = 'B'; await db.query()                  │
  A: resumes, logger.info('done')   ◀───────────────────┘
     → writes correlationId 'B'   ✗ wrong request
  ```
- **The obvious alternative:** pass the id as an argument through every controller, service, repository and helper. Every signature grows, code we do not control (libraries, callbacks) breaks the chain, and one forgotten argument means lines without an id.
- **What it does:** `AsyncLocalStorage` (built into Node, `node:async_hooks`) is a box that follows one chain of async work, like thread-local storage in Java or C#, but for promises and callbacks. `storage.run({ correlationId: 'A' }, handleA)` makes everything `handleA` calls or awaits, however deep and however much later, see `'A'`. Request B in its own `run` sees `'B'`. They cannot mix, even though they interleave on one thread.
- **When the id goes away:** never explicitly. When the request is finished, its async chain has nothing left to run, nothing refers to the stored value any more, and the garbage collector frees it like any unused object. There is no cleanup step to forget. That is why the code uses `run()` and not `enterWith()`, which sets a value with no clear end and is easy to leak.
- **The one trap:** something long-lived created inside a request keeps that request's context for as long as it lives. A Redis client created lazily on the first request would write that first request's id on its reconnect logs for hours, and so would a `setInterval` started in a handler. Create long-lived things (clients, timers, pools) at startup in `main.ts`, outside any request.

*How the id travels between services*
- Memory is not shared between services, so the id travels inside the messages:
  ```
  Browser ──HTTP──▶ gateway   creates the id, returns it as X-Request-Id
                      │ gRPC: id in metadata (gRPC's headers)
                      ▼
                    blog      reads it from the metadata
                      │ event via outbox → SNS/SQS: id in the envelope's `correlationId`
                      ▼
                    worker    reads it from the envelope
  ```
- The gateway creates the id itself and ignores any id the browser sends: a client-chosen id could be anything, for example a very long string or one with line breaks that fakes extra log lines (log injection).
- Related but different: OpenTelemetry (tracing PR) carries a *trace id* along the same paths in the standard `traceparent` header. The correlation id is for searching logs, the trace id for the timing diagram in Jaeger. Both go on every log line, so you can jump from one to the other.

*Where each service touches it*

The code lives once, in `libs/observability`. Each service is its own process with its own storage, and only its edges use it:

| Where | What is called | Examples |
|---|---|---|
| Entry points | `runWithCorrelationId(id, handler)` wraps the handling of each incoming request or message | gateway HTTP middleware (M4), gRPC server interceptor in `users` and `blog` (M6), SQS consumer in `worker` (M10), each scheduled job run with a new id (M11) |
| Exit points | `getCorrelationId()` reads the id to pass it on | gRPC client interceptor (M6), the outbox when it writes an event (M10) |
| Everything in between | nothing | controllers, services and repositories just call `logger.info(...)`; the logger reads the id by itself (pino's `mixin`) |

**How Express tells normal middleware from error handlers** (M4, every middleware)
- **What:** Express decides what kind of middleware a function is by **counting its parameters** (`fn.length`), not by its name or its types:
  - 3 parameters `(req, res, next)`: normal middleware, runs on every request.
  - 4 parameters `(err, req, res, next)`: error handler, runs **only** when an earlier middleware or route failed (threw, or called `next(err)`).
- **What goes wrong:** one parameter too many, even an unused `_error`, silently turns normal middleware into an error handler. Express then skips it on every normal request. For the correlation middleware that would mean no `X-Request-Id` and no `correlationId` on any log line. It would run only after an error, with the arguments shifted (`req` would hold the error). The opposite mistake breaks the error middleware: written with 3 parameters, it is treated as normal middleware and never receives errors, so clients get Express's default HTML error page instead of `problem+json`.
- **Why the compiler does not help:** this is a runtime rule of Express, not a type. TypeScript happily accepts either signature, and nothing fails until a request comes in.
- **The guard:** keep normal middleware at exactly 3 parameters and the error middleware at exactly 4, even when one is unused (name it `_next` rather than leaving it out). Each middleware has a test that sends a real request through an Express app, so a wrong signature fails in CI instead of in production.

**How errors from async routes reach the error handler** (M4, every async route)
- **What:** Express 5 watches the promise an `async` route returns. If it rejects, Express calls `next(err)` itself, so the error reaches our error middleware like any thrown error. Our routes need no try/catch and no wrapper.
- **What went wrong before Express 5:** Express 4 caught only errors thrown **synchronously** inside a handler. An `async` function never throws synchronously; when it fails, its promise just rejects, and Express 4 ignored that promise:
  ```ts
  app.get('/posts', async (req, res) => {
    const posts = await db.findPosts(); // rejects
    res.json(posts);
  });
  ```
  The error never reached the error middleware. The client got no response at all, and the request hung until it timed out. Node reported an `unhandledRejection`, which since Node 15 crashes the whole process by default, taking every other in-flight request down with it.
- **The workarounds people used with Express 4:**
  - **try/catch in every route,** calling `next(err)` in the `catch`. It works, but it is boilerplate, and forgetting it in one route brings the hang back.
  - **A wrapper function** that turns a rejection into `next(err)`. This is what the `express-async-handler` package does:
    ```ts
    const asyncHandler = (fn) => (req, res, next) =>
      Promise.resolve(fn(req, res, next)).catch(next);
    app.get('/posts', asyncHandler(async (req, res) => { ... }));
    ```
  - **`express-async-errors`,** imported once, which monkey-patched (rewrote at runtime) Express's router so every handler was wrapped automatically. Convenient, but it depended on Express internals and could break on any Express update.
- **Why it matters here:** Express 5 builds the wrapper's job into its router, so none of this is needed. If you read older Express code or tutorials, the wrappers above are why they exist; don't copy them into this repo. The error handler's tests include an async route that rejects, so a regression (for example a downgrade to Express 4) fails in CI.
