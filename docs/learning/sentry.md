# Sentry: error reporting

Interview preparation: the ideas first, then the tool, then how this project uses it. Facts
checked against Sentry's documentation for the Node SDK (version 11) and against real events this
project sent. Linked words are explained in the [glossary](glossary.md).

Sections 1 to 5 are general. Sections 6 to 9 are about this project: how it uses Sentry, the
pitfalls we hit, the settings we chose, and interview questions.

## 1. What it is, and the problem it solves

### The problem: "something went wrong"

Ann opens a post, and the page says "Something went wrong. Please try again." Behind it, the
gateway answered `500 INTERNAL_ERROR`. Three things are true at that moment:

- Ann knows something broke. **We don't.** Nobody is looking at the logs at 23:40.
- The error is in the logs: one line at level `error`, with the stack trace, among thousands of
  `info` lines from normal requests.
- If it happens to 200 other readers over the night, that is 200 more lines. Nothing adds them up
  into "the same bug, 201 times, since 23:40".

So the logs have the *record*, but nobody gets the *signal*. Ann might write in to say "it broke".
Most users just leave.

**Error reporting** is the missing signal. Every unexpected error is also sent to one service,
which:

1. **groups** repeats of the same bug into one [issue](glossary.md#issue), with a count and a
   first-seen and last-seen time,
2. shows each one with its [stack trace](glossary.md#stack-trace), and the
   [tags](glossary.md#tag) you attached (which service, which request),
3. **notifies** you: an email when a new issue appears, or when an old one comes back,
4. keeps track of what you did with it: resolved, archived, assigned to someone.

The next morning you see "1 new issue: `TypeError: Cannot read properties of undefined (reading
'slug')`, 201 events, first seen 23:40", and you open the stack trace instead of the log files.

### The three tools side by side

| Tool | The question it answers | Example |
|---|---|---|
| Logs (pino) | What exactly happened, line by line? | "request completed, 500, in 12 ms, correlationId 0199..." |
| Traces (OpenTelemetry + Jaeger) | Where did the time go, in which step, in which service? | "2.9 s of the 3 s were the call to the users service" |
| Errors (Sentry) | Did something break that nobody expected, how often, and where in the code? | "new issue, 201 times since 23:40, at `post.service.ts:42`" |

They point at each other: a Sentry event carries the `correlationId` (which finds the log lines)
and the trace id (which finds the trace in Jaeger).

### What Sentry is

Sentry is the best-known error reporting service. It is a company and a product: you create an
account at sentry.io, and your code sends errors to it through an [SDK](glossary.md#sdk), here
`@sentry/node`. Its source code is public and it can be run on your own servers too, but that is
a big installation (see section 5).

Sentry also sells more than errors: performance tracing, profiling, session replay (a video-like
recording of what a user did in the browser) and logs. **We use only errors.** Tracing is Jaeger's
job in this project, and logs are pino's.

## 2. Core concepts

### Organization, project, DSN

- An **organization** is your account's top level: the bill, the members, the plan.
- A **project** is one place errors go to, usually one app or one service. Ours is called
  `node-express` (the name Sentry suggested at sign-up; it can't be renamed on our plan, and the
  name has no effect). All our services can share it, told apart by the `service` tag.
- A **[DSN](glossary.md#dsn)** (data source name) is the address a project receives errors at:

  ```
  https://<public key>@o<organization id>.ingest.de.sentry.io/<project id>
  ```

  `de` is the EU region, where our account is. The public key in it can only **send**
  events to this project, not read anything. That is why browser apps ship their DSN in plain
  JavaScript. We still keep ours out of the repo: anyone with it could fill the project with fake
  errors and use up the quota.

### Event and issue

- An **[event](glossary.md#event)** is one error, sent once: the exception type and message, the
  stack trace, tags, contexts, and when it happened.
- An **[issue](glossary.md#issue)** is a group of events that Sentry thinks are the same bug. It
  decides by a **[fingerprint](glossary.md#fingerprint)**, by default built from the stack trace
  (the frames of your own code), and from the type and message when there is no usable stack. 201
  events of the same `TypeError` at the same line are one issue with the count 201.

You work with issues, not events: you resolve an issue, you get an email about a new issue. The
events inside are the examples, each with its own tags.

### Environment and release

- The **environment** says where an event came from: `local`, `dev`, `prod`. Filters, alerts and
  the issue list can be limited to one. Without it, an error from your laptop and one from
  production would look the same.
- A **[release](glossary.md#release)** is the version of the code that sent the event, usually a
  git commit id. With releases, Sentry can say "first seen in release `a1b2c3`", and you can
  resolve an issue "in the next release". We don't send releases yet (M16, with deploys).

### Issue states, and regressions

An issue is **unresolved** (new or still happening), **resolved** (you say it's fixed) or
**archived** (you decided to ignore it, for now or until it gets worse). If a resolved issue gets a
new event, Sentry reopens it and marks it as a **[regression](glossary.md#regression)**: the bug
came back. "Tell me about new issues and regressions" is the alert most teams start with.

### Tags and contexts

Both are extra data on an event, with one important difference:

- **[Tags](glossary.md#tag)** are short key-value pairs that Sentry indexes. You can search for
  them (`correlationId:0199...`), filter by them, and Sentry shows how they are spread across an
  issue's events ("90% `service:gateway`, 10% `service:blog`"). Keep them short and of few
  different values, except where an exact search is the point, as with the correlation id.
- **Contexts** are larger, structured blocks shown on the event page, but not searchable: the
  runtime (`node v24.24.0`), the operating system, the trace (`trace_id`, `span_id`).

### Stack traces and source maps

The stack trace is the list of function calls that led to the error, newest first. Each line is a
**frame**: a function, a file, a line and a column. Sentry marks frames from your own code as "in
app", and hides library frames by default.

In this project, Node runs our TypeScript files directly in development, so the frames name the
`.ts` file. In the Docker image, Node runs the compiled `dist/*.js`, and the frames would name
those, with line numbers that match nothing you can open. A
**[source map](glossary.md#source-map)** is a file next to each compiled file that says "line 150
of `app.js` comes from line 209 of `app.ts`". There are two ways to use them:

1. **In the process:** Node's `--enable-source-maps` reads the maps and rewrites every
   `error.stack` before anyone sees it. Logs and Sentry both get the `.ts` names. This is what we
   do.
2. **In Sentry:** the build uploads the maps to Sentry with a release name, and Sentry translates
   the frames when an event arrives. This is the usual way for browser apps, where you can't ship
   the maps to the user. It also lets Sentry show the code around the line. We plan it for M16.

### Breadcrumbs and scope

- **[Breadcrumbs](glossary.md#breadcrumb)** are a short trail of what happened before the error:
  the last log lines, the last outgoing HTTP calls, the last database queries. The SDK collects
  them through its default integrations. We turned those off (section 8), so our events have no
  breadcrumbs; the logs, found by the `correlationId`, play that role.
- The **scope** is the data the SDK adds to every event sent while it is active: tags, user,
  contexts. There is a global one (we put `service: gateway` there), and normally one per request,
  which the SDK's `Http` integration creates. We left that integration off, so we pass the
  request's data with each report (`captureException(error, { tags: { correlationId } })`) and
  never call `Sentry.setTag` inside a request: without a per-request scope, it would stick to
  every later event, from every request.

### Sending: SDK, integrations, transport, envelope

- The **SDK** (`@sentry/node`) is the library in your process. `Sentry.init(...)` starts it,
  `Sentry.captureException(error)` hands it an error.
- **Integrations** are the SDK's plug-ins. Each adds one thing: `linkedErrors` follows an error's
  `cause` chain, `nodeContext` adds the runtime and OS, `Http` records requests, `ContextLines`
  adds source code, `OnUncaughtException` reports crashes. Which ones are on decides what leaves
  your process.
- The **[transport](glossary.md#transport)** sends events over HTTPS to the DSN's host. It works in
  the background: `captureException` only queues the event and returns at once.
- An **[envelope](glossary.md#envelope)** is the format of one send: a few lines of JSON, a header
  and then one item per event. Our tests replace the transport with a fake one and read the
  envelopes it collects.

`Sentry.flush(timeout)` waits until the queue is empty, and `Sentry.close(timeout)` does the same
and then stops the SDK. Both answer `true` if everything went out in time and `false` if not. A
process about to exit must call one of them, or it loses what is still queued.

### Privacy: what an event may contain

An event can carry far more than the error: request bodies, headers and cookies, the logged-in
user, the source code around each frame, even the values of local variables at the moment of the
error. Any of that can be [PII](glossary.md#pii) (personal data such as emails) or a secret (a
password in a login body, a session cookie). So there are three layers:

1. **Don't collect it:** switch the integrations and options off that gather it.
2. **Scrub it in the process:** `beforeSend(event)` runs on every event just before it is sent,
   and can remove or mask fields, or drop the event (return `null`).
3. **Scrub it on arrival:** Sentry's server-side data scrubber (project settings, Security &
   Privacy) masks values of fields that look secret, such as `password`. On by default, as a last
   net.

We use all three.

### Quotas

Every plan has a monthly number of events. Ours, the free Developer plan, has 5,000 errors a
month, one user, and keeps events for 30 days. Over the quota, new events are dropped until the
month resets, so a flood of one noisy error can hide the real ones. The tools against that:
sending only real bugs (no 4xx, see section 7), Sentry's spike protection (an organization
setting), a rate limit per DSN (project settings, Client Keys), and `sampleRate` in the SDK, which
sends only a share of the errors.

### If you know Angular

Angular has a global `ErrorHandler`: every error nobody caught in a component or service ends up
in its `handleError(error)`. Sentry's Angular SDK plugs in exactly there. On the backend, the same
role is split in two: Express's error middleware sees every error from a request, and the
process's `uncaughtException` and `unhandledRejection` handlers see everything else. We report
from both, and nowhere else.

## 3. The Sentry UI

### The issue list

**Issues** in the left menu. One row per issue: the error type and message, the file and function
it happened in, the event count, the number of users (0 for us, we don't send users), and a small
graph of when it happened. Filters at the top: environment, time range, and a search box that
understands tags (`correlationId:01a2...`, `service:gateway`).

### One issue

- **The title:** `Error: sentry check`, and the place: `/app/apps/gateway/src/app.ts` in
  `<anonymous>`.
- **Under it:** when, the runtime (`node v24.24.0`), the OS (`Debian 13.8`, the base of our
  distroless image) and the environment (`local`).
- **Tags:** the box of key-value pairs. Ours are `service`, `correlationId` (for request errors)
  and `environment`, plus a few Sentry adds itself (level, runtime, OS).
- **Exception / Stack trace:** the frames, newest at the top. The top frame is where the error was
  thrown: for example `src/app.ts in <anonymous> at line 209:11`. "Full" shows library frames too;
  "Raw" shows the stack as plain text, exactly as Node printed it. Clicking a frame shows no code
  around the line for us, on purpose (no `ContextLines`, no source in the maps).
- **Contexts:** the runtime, the OS, and **Trace**, with the `trace_id`.
- **The actions:** Resolve, Archive, Assign, and a link to the issue's events, one by one.

### The trace view

Clicking the trace id opens Sentry's trace view, the "waterfall". For us it shows only the error,
at "0.00ms", because Sentry has none of our spans: tracing goes to Jaeger. Copy the trace id and
search for it in Jaeger to see the request's real timeline.

### From a user's report to the cause

1. A user writes "I got an error", and the error page shows `instance urn:uuid:0199a8f2-...`
   (from the problem+json body), or the FE shows the `X-Request-Id`.
2. In Sentry, search `correlationId:0199a8f2-...`: the event, its stack trace and its trace id.
3. In Jaeger, the trace id: where the time went, which call failed.
4. In the logs, `correlationId=0199a8f2-...`: every line of that request, in every service.

## 4. Alerts

Sentry sends nothing by itself: emails come from **alert rules**, which live in Sentry, not in
our code.

### Where to set them

- **Alerts** (left menu), **Alert rules:** the rules of each project. New projects often start with
  one that Sentry's onboarding offered, such as "alert me on new high-priority issues".
- **Settings, Account, Notifications:** what you personally want to receive at all (issue alerts,
  workflow emails, the weekly report). If issue alerts are switched off here, no rule can email
  you.

### What an issue alert is made of

- **When:** "a new issue is created", "an issue changes from resolved to unresolved" (a
  regression), or "an issue is seen more than 10 times in 1 hour".
- **If:** filters, for example "the event's environment is `prod`". Without this, every error
  from your own laptop would email you too.
- **Then:** the action: an email to you or a team, or a message in Slack or another connected
  tool.

### What to set up for this project

1. **New issue or regression, in `prod`, sends an email.** The basic signal: something broke that
   wasn't broken before.
2. **Optionally: an issue seen more than N times in an hour.** The "something is on fire" signal,
   and the early warning that a flood is eating the monthly quota.
3. **Nothing for `local`:** you see those errors as they happen anyway.

Until the demo runs somewhere other than your Mac (M14), there is no `prod`, so rule 1 has nothing
to fire on yet. The rules are not in the repo; a team that wants them reviewed and versioned
manages them with Terraform, which has a Sentry provider (M16).

## 5. Compared with the alternatives

| Option | What it is | Compared with Sentry |
|---|---|---|
| **Self-hosted Sentry** | The same product on your own servers | No quota and your data stays with you, but about 20 containers (Kafka, ClickHouse, Postgres, Redis, ...) and several GB of memory |
| **GlitchTip** | A small open-source service that accepts Sentry's SDKs | Self-hosted and light: one app, Postgres and Redis. Fewer features. A good choice when the data must stay in-house |
| **Rollbar, Bugsnag, Honeybadger** | Hosted error reporting, like Sentry | The same idea, different pricing and UIs. Sentry has the largest ecosystem of SDKs |
| **Datadog, New Relic** | Full observability platforms with error tracking built in | One tool for logs, traces, metrics and errors, at a much higher price; worth it when you already pay for the platform |
| **Alerts from the logs** (CloudWatch metric filters and alarms, Loki and Grafana) | A query on the log store, for example "more than 5 lines at `error` in 5 minutes" | No extra tool, but no grouping, no counts per bug, no "new" or "regressed", no stack trace view |

In AWS there is no direct equivalent. The nearest is CloudWatch Logs with a metric filter on the
error level and an alarm, which gives the "something is wrong" signal without the grouping.

## 6. How this project uses it

### The pieces

| Piece | Where | What it does |
|---|---|---|
| `startErrorReporting` | `libs/observability`, entry point `@blog/observability/error-reporting` | `Sentry.init` with our settings; returns an `ErrorReporter` with `report(error, { correlationId })` and `close(timeoutMs)` |
| `reportError` option | `libs/http`, `errorHandler` | Called for every 5xx, with the request's correlation id. `libs/http` does not know Sentry exists |
| `errorReporter` option | `libs/observability`, `registerCrashHandlers` | A crash is reported, then the process waits for the send |
| `main.ts` | `apps/gateway/src/main.ts` | Starts it only when `SENTRY_DSN` is set, hands it to both, and closes it on shutdown |
| Config | `libs/config`, `errorReportingEnvSchema` | `SENTRY_DSN` (an `https://` URL, optional) and `SENTRY_ENVIRONMENT` (`local`, `dev`, `prod`, default `local`) |

Sentry has its own entry point because it is a large package, and `libs/redis` imports the main
index of `libs/observability`: only `main.ts` loads it.

### One 5xx, step by step

1. A route throws. Express 5 passes the error to our `errorHandler`.
2. The handler answers 500 `INTERNAL_ERROR` with no details, and attaches the error to the
   request's log line.
3. Because the status is 500 or more, it calls `reportError(err, { correlationId })`.
4. `report` calls `Sentry.captureException`, adding the `correlationId` tag only if there is one.
5. The SDK builds the event: the stack trace (already in `.ts` thanks to source maps), the global
   tag `service: gateway`, the runtime and OS contexts, and the trace id of the active span.
6. `beforeSend` runs it through the same secret scrubber as the logs.
7. The transport queues it and sends it in the background. The response to the client did not
   wait for any of this.

A 4xx (404, 400, 415, 429) stops at step 2: it is the client's mistake, not a bug.

### One crash

1. Something throws outside any request, or a promise fails with nobody waiting for it.
2. The crash handler writes one `fatal` log line.
3. It calls `report(error)`, with no correlation id: a crash belongs to no request.
4. It calls `close(2000)` and waits: at most 2 s for the queue to empty.
5. Whatever `close` answers, or even if it fails, the process exits with 1. A crashed process
   must never hang.

### When the gateway stops

Error reporting is one of the resources `createShutdown` closes, after the HTTP server and Redis,
before tracing. `close(2000)` sends what is still queued. If it answers `false` (Sentry
unreachable), the shutdown logs `failed to close resource` and exits with 1: reports were lost,
and the exit code says so.

### With no DSN

Tests, CI and anyone who clones the repo run without `SENTRY_DSN`. Then `startErrorReporting` is
never called, `reportError` is `undefined`, and nothing leaves the machine. Compose passes the
variable through only when it is set (`SENTRY_DSN:` with no value).

### How it is tested

- **`start-error-reporting.spec.ts`:** a fake transport (`Sentry.createTransport`) collects the
  envelopes instead of sending them. The tests check the environment, the `service` and
  `correlationId` tags, that a secret set on the scope is scrubbed, that no crash listeners are
  added, and that the trace id of an active span is in the event.
- **`error-handler.spec.ts`:** which errors call `reportError` (a thrown `Error`, a rejected
  async route, a thrown string, a 503) and which don't (404, 400, 429), and that the correlation
  id is the `X-Request-Id` the client got. The body parser and router tests there prove those
  errors answer a 4xx, which is never reported.
- **`crash-handlers.spec.ts`:** the process exits only after `close` finishes, also when `close`
  answers `false` or fails, and at once without a reporter.
- **`app.spec.ts`:** the gateway really passes `reportError` to its error handler.
- **By hand, against the real Sentry:** a temporary failing route and a temporary crash, locally
  and in the image, checked in the UI: the tags, the trace id matching Jaeger, and the `.ts` frame
  (`src/app.ts:209:11`).

### What comes later

- **Releases and source map upload (M16):** the build sends the commit id as the release and
  uploads the maps, so issues show "first seen in release ...", and the stack shows the code
  around the line.
- **The other services:** each one's `main.ts` does the same as the gateway's.
- **Alerts:** the rules from section 4, once there is a `prod`.
- **Quota protection (M14):** spike protection, a DSN rate limit or `sampleRate`, if a Redis
  outage with fail-closed rate limits (M5) ever turns every request into a reported 503.
- **The SSRF allowlist (M4):** once the gateway's outbound calls are limited to known hosts,
  Sentry's ingest host must be on the list, or every report is blocked.

## 7. Pitfalls we hit

The full list, each with its fix, is in [technologies.md](../technologies.md) under Sentry. These
are the ones worth telling in an interview:

- **"Errors only" was not errors only.** Passing an `integrations` list *adds* to about 30
  default integrations. A test caught `ContextLines` sending the source lines around the error,
  including a password from a test fixture, and `OnUncaughtException` adding its own crash
  listener. Only `defaultIntegrations: false` makes our list the whole list.
- **The crash report that never arrived.** `captureException` only queues. A crash handler that
  exits right after it loses the one error you most want. We wait for `close`, but never more
  than 2 s, and exit even if it fails.
- **A client could spend our quota.** Body parser errors such as `Content-Encoding: bogus` ended
  as 500s, so every such request would have been a Sentry event. One `curl` loop could have used
  up the 5,000 a month. We fixed the error handler first (#110): every client error is a 4xx.
- **Stack traces from the image named `dist/*.js`.** Fine locally, useless in production, until
  `--enable-source-maps`.
- **An empty DSN from compose.** `${SENTRY_DSN:-}` hands the container an empty string, which the
  config rightly refuses. `SENTRY_DSN:` with no value passes it through only when it is set.

## 8. The settings we chose

| Setting | Our value | Default | Why |
|---|---|---|---|
| What we send | errors only | errors (tracing, profiling, logs are opt-in) | Jaeger and pino do the rest |
| `defaultIntegrations` | `false` | about 30 integrations | Only what we chose leaves the process |
| `integrations` | `linkedErrors`, `dedupe`, `functionToString`, `nodeContext`, `systemError`, `openTelemetryIntegration()` | (added to the defaults) | The `cause` chain, no duplicate sends, readable names, runtime and OS, system error codes, the trace id |
| `dataCollection` | everything off | everything on | No bodies, headers, cookies or variable values |
| `beforeSend` | the logs' secret scrubber | none | A second lock behind `dataCollection` |
| Tags | `service` always, `correlationId` per request | none | Tell services apart; find one request's error |
| `environment` | `SENTRY_ENVIRONMENT`: `local`, `dev` or `prod` | `production` | Filter and alert per environment |
| Sentry's own OpenTelemetry setup | off | off in v11 | Our tracer provider is the only one |
| What is reported | every 5xx and every crash | (whatever you call it for) | 4xx are the client's mistakes |
| Wait on crash | at most 2 s | (none: it's up to you) | Long enough for one send, short enough for a broken process |
| Wait on shutdown | at most 2 s; `false` fails the stop | (none) | Inside the 10 s shutdown deadline; lost reports are visible |
| Source maps | `--enable-source-maps` in the process | none | `.ts` frames without uploading anything |
| Region | EU (`ingest.de.sentry.io`) | US | Where the account was created |

## 9. Interview questions

**Logs, traces, error reporting: why all three?**
Logs record everything, line by line, but nobody reads them until they know something is wrong.
Traces show how one request went through the system, and where the time went. Error reporting
watches for unexpected errors, groups them by bug, counts them and alerts you, so you learn that
something broke before a user tells you. They link to each other by ids: the correlation id and
the trace id.

**What does Sentry do that a log search can't?**
It groups: 200 events of the same bug are one issue with a count, a first-seen time and a graph.
It knows what is new and what came back (a regression of a resolved issue), and alerts on that.
It shows the stack trace and the tags in a UI made for that. A log search can tell you that errors
happened; it can't tell you that this one is new since the last deploy.

**What should be reported, and what not?**
Only what is a bug or an outage on our side: 5xx answers and crashes. A 4xx is the client's
mistake (a typo in a URL, a bad body) and expected; reporting it fills the quota with noise and
hides the real issues. That also means a client must never be able to cause a 500, or anyone can
flood the error reporting.

**How do you keep personal data and secrets out of error reports?**
In layers: don't collect it (turn off the SDK's request, cookie and variable collection), scrub
what is left in `beforeSend`, and keep the service's own server-side scrubbing on as a last net.
Never attach request bodies "for debugging"; attach an id that finds them in your own logs.

**Why must a crashing process wait before it exits, and for how long?**
The SDK sends in the background; `captureException` only queues. Exiting at once loses the
report. So the crash handler calls `close` or `flush` with a short timeout, a few seconds at most,
and exits after it no matter what: the process is in an unknown state, and the orchestrator should
replace it quickly.

**Why does production need source maps for error reports?**
Production runs compiled or bundled JavaScript, so a stack trace names files and lines that don't
exist in your editor. Source maps translate them back. On a server, `node --enable-source-maps`
does it in the process; for browser code, the build uploads the maps to the error service, which
translates the frames on arrival.

**Is the DSN a secret?**
Not really: it can only send events, not read them, and browser apps ship it in their JavaScript.
But someone with it can send fake events and use up the quota, so on the backend it is kept out of
the repo and passed as an environment variable, and a rate limit per DSN is a sensible extra.
