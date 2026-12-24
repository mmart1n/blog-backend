# OpenTelemetry and Jaeger

Interview preparation: the ideas first, then the tools, then how this project uses them. Facts
checked against the OpenTelemetry specification and JavaScript docs, the W3C Trace Context
standard and the Jaeger v2 docs. Linked words are explained in the [glossary](glossary.md).

Sections 1 to 4 are general. Sections 5 to 8 are about this project: how it uses tracing, the
pitfalls we hit, the settings we chose, and interview questions. The span names and settings in
them were checked against a real run of the gateway.

## 1. What it is, and the problem it solves

### The problem: "the page was slow"

From M6 on, opening one post is not one program doing one thing. Follow one click:

1. The Angular app asks for `GET /api/v1/posts/hello-world`.
2. nginx passes it to the **gateway**.
3. The gateway checks the session in **Redis**, then asks the **blog** service for the post, over
   gRPC.
4. The blog service reads the post from **PostgreSQL**, then asks the **users** service for the
   author's name, also over gRPC.
5. The answers travel back the same way.

Ann, a reader, says: "the page took 3 seconds". Where did the 3 seconds go?

The logs can't really tell you. Thanks to the correlation id, you can find every log line of Ann's
request, in all three services. But a log line says **that** something happened, at one moment. It
doesn't say how long each step took, which step waited for which, or which ones ran at the same
time. You would have to subtract timestamps by hand across three services, and hope every slow
step happened to log something.

What you want is a picture like this one, for Ann's request:

```
gateway   GET /api/v1/posts/hello-world  ████████████████████████████████  3000 ms
gateway     Redis GET session            █                                   2 ms
gateway     gRPC blog.GetPost             ██████████████████████████████  2990 ms
blog          PostgreSQL SELECT post       █                                 8 ms
blog          gRPC users.GetNames           █████████████████████████████ 2970 ms
users           PostgreSQL SELECT names      ████████████████████████████ 2960 ms
```

This picture is a **[trace](glossary.md#trace)**, and each bar is a **[span](glossary.md#span)**.
At first sight, four things look slow: four bars of about 3 seconds. But there is only one slow
thing, because **a bar includes the time of every bar indented under it**. The bars are nested,
not added up. Read it from the bottom:

1. `users` runs `SELECT names` for 2960 ms. The database is busy all that time.
2. `blog` asked `users` for the names (`gRPC users.GetNames`) and waited for the answer. The answer
   came only after the query in line 1 finished, so this bar is the 2960 ms of the query plus
   10 ms of network and work in `users`.
3. The gateway asked `blog` for the post (`gRPC blog.GetPost`) and waited, so its 2990 ms
   contain the 8 ms post query, the 2970 ms of line 2, and a few ms of `blog`'s own work.
4. The whole request, 3000 ms, contains the 2 ms Redis call, the 2990 ms of line 3, and a few ms
   of the gateway's own work.

Three of the four long bars are callers waiting for the one below them, like a delayed parcel:
the courier, the sorting centre and you are all "waiting 3 days", but only one truck is late.

To find the culprit, look at how long each span worked **on its own**, not counting the spans
under it. Tracing tools call this **self time**: the span's duration minus the time covered by
its children.

| Span                              | Duration | Covered by its children | Self time   |
| --------------------------------- | -------- | ----------------------- | ----------- |
| gateway `GET /posts/hello-world`  | 3000 ms  | 2 + 2990                | ~8 ms       |
| gateway `gRPC blog.GetPost`       | 2990 ms  | 8 + 2970 (in `blog`)    | ~12 ms      |
| blog `gRPC users.GetNames`        | 2970 ms  | 2960 (in `users`)       | ~10 ms      |
| users `PostgreSQL SELECT names`   | 2960 ms  | nothing                 | **2960 ms** |

A quicker rule that gives the same answer: **follow the longest bar down the tree until it has no
long child.** That last bar is where the time really goes. Here it's the `users` service's
database query; everything else was fast. Maybe an index is missing.

### The three kinds of telemetry

[Telemetry](glossary.md#telemetry) is the data a program sends about itself while it runs. There are
three kinds, and they answer different questions. Think of a parcel delivery company:

| Kind        | What it is                                                         | Parcel company                                      | Question it answers                       |
| ----------- | ------------------------------------------------------------------ | --------------------------------------------------- | ----------------------------------------- |
| **Logs**    | Text lines about single events (we use pino, JSON lines)           | The driver's diary: "10:02 parcel 42 left Sofia"    | What exactly happened?                    |
| **Metrics** | Numbers counted over time: requests per second, error rate, memory | The dashboard: "1,200 parcels today, 3% late"       | Is the system healthy, and is it getting worse? |
| **Traces**  | The timeline of one request across every service it touched        | The tracking page of parcel 42, every stop and how long it waited | Where did the time go for this request? |

You need all three. Metrics tell you **that** something is wrong ("5% of requests are slower than
2 s since 14:00"). A trace of one of those slow requests tells you **where**. The logs of that
request tell you **why** (the error message, the input). Being able to answer questions like these
about a running system, without adding new code first, is called
[observability](glossary.md#observability).

### What OpenTelemetry is

OpenTelemetry (often written OTel) is an open **standard** for producing telemetry, plus the
**libraries** that implement it in each language. It is a CNCF project, created in 2019 by merging
two older projects, OpenTracing and OpenCensus. It is made of:

- **The API:** the functions your code calls, such as "start a span" and "end a span". It does
  nothing on its own: without an SDK behind it, every call is a no-op (does nothing). This is on
  purpose: a library such as Express can call the API, and it costs nothing in apps that don't use
  tracing.
- **The SDK:** the engine behind the API. It decides which spans to keep, collects them and sends
  them away.
- **[Instrumentations](glossary.md#instrumentation):** ready-made packages that create spans for
  popular libraries (Node's `http`, Express, Redis clients, PostgreSQL drivers), so you don't write
  them yourself.
- **[OTLP](glossary.md#otlp):** the OpenTelemetry Protocol, the standard format for sending
  telemetry over the network.
- **The [Collector](glossary.md#collector):** an optional program that receives telemetry, filters
  or changes it, and forwards it.

What OpenTelemetry is **not**: it doesn't store traces and has no screen to look at them. That's
what a tracing backend is for.

### What Jaeger is

Jaeger is one such backend: a program that **receives** traces, **stores** them and **shows** them
in a web page. It started at Uber and is also a CNCF project. Since version 2 (2024), Jaeger is
built on top of the OpenTelemetry Collector, and it accepts OTLP directly.

The split matters. Our gateway only speaks OpenTelemetry. Locally the traces go to Jaeger; in AWS
they could go to X-Ray; a company might use Grafana Tempo or Datadog. Changing the backend means
changing one address in the config, not the code. Without a shared standard, each backend had its
own library, and switching vendors meant rewriting the tracing code of every service. This is
called [vendor lock-in](glossary.md#vendor-lock-in), and avoiding it is OpenTelemetry's main
selling point.

| Piece                          | Who makes it          | Lives where                        | Job                                    |
| ------------------------------ | --------------------- | ---------------------------------- | -------------------------------------- |
| OpenTelemetry API and SDK      | OpenTelemetry project | inside each service (npm packages) | create spans, send them away           |
| Instrumentations               | OpenTelemetry project | inside each service (npm packages) | create spans for `http`, Express, ...  |
| OTLP                           | OpenTelemetry project | on the network                     | the format the spans travel in         |
| Jaeger                         | Jaeger project        | its own container                  | store spans, show them in a web page   |

## 2. Core concepts

### Trace and span

A **span** is one piece of work with a start and an end: "handle the HTTP request", "run this
Redis command", "call the blog service". A **trace** is all the spans of one request, connected
into a tree.

Every span has:

- a **trace id**: the same for every span of one request (32 hex characters, for example
  `4bf92f3577b34da6a3ce929d0e0e4736`). It says "this belongs to Ann's request";
- its own **span id** (16 hex characters, for example `00f067aa0ba902b7`);
- a **parent span id**: the span that started it. The first span of a trace has no parent, and is
  called the **root span**;
- a **name** (`GET /api/v1/posts/:slug`), a **start time** and an **end time**.

The parent links turn the spans into a tree. In Ann's request:

```
GET /api/v1/posts/:slug            (root span, gateway)
├── Redis GET                      (child of the root)
└── gRPC blog.GetPost              (child of the root)
    ├── PostgreSQL SELECT          (child of GetPost, in the blog service)
    └── gRPC users.GetNames        (child of GetPost)
        └── PostgreSQL SELECT      (child of GetNames, in the users service)
```

A tracing backend draws this tree as the bar picture from section 1, called a
[waterfall](glossary.md#waterfall) view: one bar per span, indented under its parent, its length
showing how long it took. Two bars that overlap ran at the same time; a gap between a parent's
start and its first child's start is time spent in the parent's own code.

### What a span carries besides its times

- **Attributes:** key and value pairs with details, for example `http.request.method = GET`,
  `http.response.status_code = 200`, `http.route = /api/v1/posts/:slug`. You can search by them in
  the backend ("every span with status 500"). OpenTelemetry fixes the names of the common ones, so
  every library and backend means the same thing by `http.route`. These fixed names are called
  [semantic conventions](glossary.md#semantic-conventions).
- **Status:** `Unset` (the default), `Ok` or `Error`. A span with `Error` shows in red.
- **Events:** moments inside a span, each with a time and its own attributes. The most common one
  is an exception: "at 10:02:03.120, `TimeoutError: no answer in 2 s`".
- **Span kind:** what role the span plays in a conversation between programs. `Server` (we
  received a request), `Client` (we sent one and waited for the answer), `Producer` and `Consumer`
  (we put a message on a queue, or took one off), or `Internal` (work inside our own process).
  The backend uses it to draw arrows from a `Client` span in one service to the `Server` span in
  the next.

What a span should **not** carry: secrets (passwords, tokens, cookies), personal data you don't
need (emails), and anything with millions of different values as an attribute you will search by,
such as a full URL with ids in it. Backends index attributes, and every new value costs memory;
too many different values is called high [cardinality](glossary.md#cardinality). That's why the
span name and `http.route` use the route pattern `/posts/:slug`, not `/posts/hello-world`.

### Resource: who produced the span

Every span also gets the attributes of the program that made it, called the **resource**: mainly
`service.name = gateway`, plus things like the service version and the host name. It's how Jaeger
knows that a span came from the gateway and not from `blog`. It's set once at startup, not per
span.

### How a span finds its parent inside one service

When the Redis instrumentation starts a span for `GET session:abc`, how does it know which HTTP
request that command belongs to? Hundreds of requests run at the same time in one Node process,
taking turns while each waits for Redis or the network.

It uses the same tool as our correlation id: `AsyncLocalStorage`, a box that follows one chain of
async work (explained with an example in
[technologies.md, "Correlation id and AsyncLocalStorage"](../technologies.md#production-patterns)).
OpenTelemetry calls what's in the box the **[context](glossary.md#context)**: "the span that is
active right now". The story:

1. Request A arrives. The `http` instrumentation starts span A and puts it in the box for
   everything that handles request A.
2. Request B arrives while A waits for Redis. Its handling gets its own box, with span B.
3. The code of request A sends `GET session:abc`. The Redis instrumentation looks in the box, finds
   span A, and makes its new span a child of A.
4. Request B's Redis command, at nearly the same moment, finds span B in its box. The two never
   mix, although they run on one thread.

### How the trace id travels to the next service: context propagation

The box exists only inside one process. When the gateway calls the blog service, the blog service
has its own memory and knows nothing about Ann's trace. So the trace id has to travel **inside the
request** itself. This is called [context propagation](glossary.md#context-propagation).

For HTTP, the standard is the W3C Trace Context header, `traceparent`:

```
traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01
             │  │                                │                │
             │  trace id (32 hex)                │                flags: 01 = sampled
             version (always 00 today)           parent span id (16 hex)
```

The story, with the gateway calling the blog service:

1. The gateway's span for the call, `gRPC blog.GetPost`, has the span id `00f067aa0ba902b7`.
2. Before the call goes out, the instrumentation writes `traceparent` with Ann's trace id and that
   span id into the outgoing request. This step is called **inject**.
3. The blog service's instrumentation reads the header from the incoming request (**extract**). It
   starts its own `Server` span with the same trace id, and the gateway's span as its parent.
4. Jaeger receives spans from both services separately, sees the same trace id and the parent
   link, and draws them as one tree.

gRPC has no HTTP headers in the usual sense, but it has **metadata**, which works the same way, so
`traceparent` goes there (M6). A message on a queue (SQS, M10) carries it in its attributes or in
our event envelope, so the worker's spans join the trace of the request that caused the message.

The flags' last bit, "sampled", tells the next service whether this trace is being recorded at all.
More in [Sampling](#sampling-keeping-only-some-traces).

What if a service in the middle doesn't pass the header on? The trace breaks into two: the
services after it start a new trace with a new id, and the backend shows two unrelated trees.

A related header, `baggage`, carries your own key and value pairs to every later service (for
example `tenant=acme`). We don't use it.

### Instrumentation: automatic and manual

**Automatic instrumentation** means that the instrumentation packages wrap the functions of other
libraries while they are being loaded. The `http` instrumentation replaces Node's
`http.Server`'s request handling with its own version that starts a span, calls the original, and
ends the span when the response is finished. This replacing of another module's functions at
runtime is called [monkey patching](glossary.md#monkey-patching).

If you know Angular: it's like an `HttpInterceptor` that adds timing and a header to every
request, except that nobody registers it in a module. It wraps Node's `http` itself, so it sees
every request of every library that uses `http`, Express included.

The catch is **timing**. A patch can only wrap a module that is loaded **after** the patch is
installed. Picture the order:

```
Wrong:  main.ts imports express  →  express loaded, original functions  →  SDK starts, too late
Right:  node --import ./instrumentation.ts  →  SDK starts, hooks ready  →  main.ts imports express (patched)
```

In an ES module, every `import` runs before any line of the file, so starting the SDK on the first
line of `main.ts` is already too late. Nothing fails: there are simply no spans, and Jaeger stays
empty. That's why the SDK goes in its own file, loaded with `node --import` before the app. For ES
modules the SDK also registers a **loader hook**: a function Node calls for every module it loads,
which lets the instrumentation patch `import`ed modules, not only `require`d ones.

**Manual instrumentation** means creating spans yourself for work no library knows about, through
the API. We don't need it yet, but this is how it looks:

```ts
import { trace, SpanStatusCode } from '@opentelemetry/api';

const tracer = trace.getTracer('blog');

async function renderSitemap() {
  // startActiveSpan puts the new span in the context box, so spans started inside it (a database
  // query, say) become its children.
  return tracer.startActiveSpan('render sitemap', async (span) => {
    try {
      span.setAttribute('sitemap.posts', 120);
      return await buildXml();
    } catch (error) {
      span.recordException(error as Error);
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw error;
    } finally {
      // A span that is never ended is never sent.
      span.end();
    }
  });
}
```

### Inside the process: tracer, processor, exporter

When a span ends, it doesn't go to Jaeger at once. The SDK passes it along a small pipeline:

1. **Tracer:** creates spans. Each instrumentation has its own tracer, named after it.
2. **Span processor:** receives each finished span. The **batch** span processor puts spans in a
   queue in memory and sends them in groups: every few seconds, or as soon as a group is full.
   Sending each span alone, the **simple** span processor, would mean one network call per span,
   which is fine in tests and much too slow under real traffic.
3. **[Exporter](glossary.md#exporter):** turns a group of spans into the wire format and sends it.
   The OTLP exporter sends them to an address such as `http://jaeger:4318`. There is also an
   in-memory exporter that just keeps spans in an array, which is what unit tests use.

Two things follow from the batching, both worth knowing for interviews:

- **Spans can be lost when the process stops.** Spans still in the queue when the process exits
  are gone. So a service tells the SDK to send what it has (shut down the SDK) during its
  graceful shutdown, before exiting.
- **The app never waits for the backend.** Sending happens in the background. If Jaeger is down,
  the queue fills up, and when it's full new spans are dropped. Requests keep working. Losing
  traces is better than slowing down users.

OTLP runs over two transports, on two standard ports: **4317** for gRPC and **4318** for HTTP.

### The npm packages we use

OpenTelemetry is split into many small packages, so a service installs only the parts it uses.
Each one below has one job, and the "Part" column ties it to the pieces described above.

| Package                                    | Part            | What it does here                                                                                                                                   |
| ------------------------------------------ | --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@opentelemetry/api`                       | API             | What our code calls: reads the active span for the `traceId` on log lines. Without an SDK every call does nothing, so code that uses it never breaks |
| `@opentelemetry/sdk-node`                  | SDK             | The engine: tracer, batch span processor, context in `AsyncLocalStorage`, `traceparent` propagation. `NodeSDK` wires them up in one object         |
| `@opentelemetry/exporter-trace-otlp-proto` | Exporter        | Sends finished spans to Jaeger over OTLP/HTTP (port 4318), encoded as protobuf: compact binary, field numbers instead of field names                 |
| `@opentelemetry/instrumentation-http`      | Instrumentation | Patches Node's `http`: one span per incoming request and per outgoing call, and reads and writes the `traceparent` header                             |
| `@opentelemetry/instrumentation-express`   | Instrumentation | Patches Express: a span per middleware and route handler, and names the request span after the route (`GET /api/v1/posts/:id`)                       |
| `@opentelemetry/instrumentation-redis`     | Instrumentation | Patches node-redis (`@redis/client`): a span per command. We record the command name only, because keys can hold session ids                         |
| `import-in-the-middle`                     | Loader hook     | Lets the instrumentations patch packages that ES modules `import`, not only ones loaded with `require()`. Without it, Express is never patched        |
| `@opentelemetry/context-async-hooks`       | SDK (tests)     | A dev dependency: the context manager the SDK uses. Unit tests register it on its own, so a span can be made active without starting the whole SDK   |

The version numbers look mismatched (`1.10`, `0.303`, `0.75`, `3.7`) because each number means
something different:

- **1.x** (`api`): stable. The API changes as little as possible, because every library that
  calls it depends on it.
- **0.x** (`sdk-node`, the exporter, the `http` instrumentation): still marked experimental by
  the OTel project, so even a minor version may change things. They are released together with
  the stable SDK parts, and must be kept at the same version.
- **0.75** (Express and Redis): these come from a second repository, "contrib", with its own
  release cycle.
- **3.7** (`import-in-the-middle`): not an OTel package at all. Datadog started it, and OTel uses
  it.

The pieces have to agree. `sdk-node` 0.303 accepts only `api` 1.10.x, and the SDK and our code
must share one copy of the API: the SDK registers the active tracer and context in a global that
the API reads, so a second copy would not see them.

### The Collector: an optional middle station

Services can send their spans straight to the backend. Many companies put the OpenTelemetry
Collector in between: a separate program that receives telemetry from all services, processes it,
and forwards it. It's built from three kinds of parts:

- **receivers** take data in (OTLP, or older formats such as Zipkin);
- **processors** change it: drop health check spans, remove an attribute that holds personal data,
  add the cluster name, or decide which traces to keep (tail sampling, next section);
- **exporters** send it on, to one backend or to several at once.

Why bother: the services stay simple (they always send OTLP to the same local address), and
switching or adding a backend is a Collector config change, with no redeploy of any service. In
AWS, the AWS Distro for OpenTelemetry (ADOT) is a Collector that knows how to send to X-Ray.

We don't run a separate Collector: Jaeger v2 has the Collector's receiving part built in, which is
enough for one machine.

### Sampling: keeping only some traces

A busy site serves thousands of requests a second. Keeping a trace of every one costs network,
storage and money, and almost all of them look the same. So you keep only some. This is
[sampling](glossary.md#sampling), and there are two ways to decide:

**Head sampling** decides at the **start** of the trace, in the first service. For example "keep
10%": the gateway rolls a die for each new trace and writes the result in the `traceparent` flags.
Every later service reads the flag and follows the same decision, so a trace is either complete or
not recorded at all. This "follow the decision of the caller" rule is called **parent-based**
sampling. Head sampling is cheap, because a trace that isn't kept costs almost nothing. Its
weakness: it decides before knowing how the request goes, so the one request in a thousand that
failed is probably among the 90% thrown away.

**Tail sampling** decides at the **end**, after seeing the whole trace: "keep every trace with an
error, every trace slower than 2 s, and 5% of the rest". That keeps exactly the interesting ones.
But a single service can't do it, because it only sees its own spans. It needs a Collector that
holds all spans of every trace in memory for a while, until the trace is complete, then decides.
More memory, and one more program to run.

Tail sampling usually runs in the Collector. Jaeger v2 is built on the Collector, so it can do it
too: this project keeps every 5xx, every slow trace and a share of the rest, in Jaeger itself
(section 5, "Which traces are kept").

### Traces and logs together

A trace shows where the time went; the log lines of the same request show what happened. To jump
from one to the other, every log line written during a request also gets the current `traceId`
and `spanId`. In Jaeger you find a slow trace, copy its trace id, and search the logs for it; or
you find an error in the logs and open its trace.

How this relates to our correlation id: both identify one request, and both travel to every
service. The correlation id is ours: it's in every log line, in our event envelopes, and in the
`X-Request-Id` header for the FE, and it exists even with tracing off. The trace id is
OpenTelemetry's, and it's what the tracing backend searches by. We keep both, and put each one
where the other can find it.

### If you know Angular

| Tracing idea                          | Closest Angular idea                                                      |
| ------------------------------------- | ------------------------------------------------------------------------- |
| Automatic instrumentation of `http`   | An `HttpInterceptor` that times every request, registered for you         |
| `traceparent` header                  | An interceptor that adds an `Authorization` header to every outgoing call |
| Context (the active span)             | Zone.js: knows which async work belongs to which task, across `await`      |
| Span tree                             | The Performance tab's flame chart in Chrome DevTools, across several programs |
| The API without an SDK (no-op)        | Calling `console.log` with the console closed: the call costs nothing      |

## 3. Jaeger

### What it stores and shows

Jaeger receives spans over OTLP and keeps them in a storage of your choice: memory, Elasticsearch,
OpenSearch or Cassandra in production. The **all-in-one** image used locally runs everything in
one container and keeps the spans **in memory**, so they are lost when the container restarts. For
a laptop that's exactly right.

The web page is on port **16686**. The screenshots below are from Jaeger 2.23 with HotROD, a small
demo app that the Jaeger project publishes: a taxi-booking site made of several services
(`frontend`, `customer`, `driver`, `route`, plus a MySQL and a Redis that it only pretends to
call). One click on "book a ride" there crosses all of them, much like our gateway, `blog` and
`users` will from M6. The demo also makes some Redis calls fail on purpose, so there is something
to find.

The numbered orange notes on each picture point at what to look at, in reading order; the text
under each picture explains them in more detail.

#### Search

![Jaeger's search page: a form on the left, a dot chart of trace durations at the top, and a table of four traces](images/jaeger-search.png)

- **On the left, the form.** Pick a **service** (here `frontend`, the service where the requests
  start) and, if you want, a **span name** (an operation such as `GET /dispatch`). **Attributes**
  narrows it further, for example `http.response.status_code=500` or `error=true`. **Min
  Duration** is the most useful field when hunting slow requests: `2s` shows only the traces that
  took at least 2 seconds.
- **At the top right, the dot chart.** One dot per trace found: across is when it happened, up is
  how long it took. Slow requests stand out at the top. Clicking a dot opens that trace.
- **Below, the table.** One row per trace:
  - its name (the root span: service and operation);
  - the services it crossed, with how many spans each had (`frontend (13)`);
  - its total number of spans;
  - its number of spans with errors (the red boxes);
  - its duration.

  Ticking two rows and pressing **Compare Traces** shows them side by side, to see what a slow
  one did that a fast one didn't.

#### Trace view: the waterfall

![A Jaeger trace: a summary line, a small overview of the whole trace, then the span tree on the left and one bar per span on the right](images/jaeger-trace.png)

This is one trace, `frontend: GET /dispatch`, read from top to bottom:

- **The summary line:** the trace took 707 ms, crossed 6 services, the tree is 4 levels deep, and
  it has 39 spans.
- **The small overview below it** shows the whole trace squeezed into one strip. Dragging across
  it zooms the waterfall into that part.
- **On the left, the span tree:** one row per span, with the service name in front, then the span
  name, and labels for its most useful attributes (`200` is the HTTP status). The number in a box
  (`12`, `13`) is how many child spans it has; clicking it folds them away. Indentation shows the
  parent: `customer GET /customer` is a child of `frontend HTTP GET`, the call that `frontend`
  made to the `customer` service.
- **On the right, the bars:** one bar per span, placed on the time line at the top (0 to 707 ms),
  its colour showing the service. The `mysql SQL SELECT` bar alone takes 334 of the first 335 ms:
  in that part of the request, the database query is where all the time went.
- **The red dots** in front of two `redis-manual GetDriver` rows mark spans with status `Error`.

The same picture shows two patterns from the list below. The thirteen `GetDriver` bars come one
after another: one Redis call per driver, each waiting for the one before (the N+1 pattern). And
the `route` calls at the bottom start in small groups: the code runs only a few of them at a
time.

#### One span opened

![One failed Redis span opened: its attributes, its resource, and two events, one of them an exception with the message "redis timeout"](images/jaeger-span.png)

Clicking a row opens the span's details:

- **Attributes:** the span's own details. Here `db.system.name = redis` and
  `db.operation.name = GET` are [semantic conventions](glossary.md#semantic-conventions), the
  names every Redis instrumentation uses. `param.driverID` is one the demo added itself.
- **Resource:** who made the span: `service.name = redis-manual`, the host name, and which SDK
  (here the Go one; ours will say `nodejs`).
- **Events:** moments inside the span. This span has an `exception` event with
  `exception.message = redis timeout`, which is why it's red, and a log line the demo attached to
  the span.
- **SpanID**, bottom right: the id to search the logs for, next to the trace id at the top of the
  page (`0f0d99d`, the start of the full id).

#### The other screens

- **Compare:** the two traces ticked on the search page, side by side.
- **System Architecture:** a map of which service calls which, drawn from the traces themselves.
  Nobody has to keep a diagram up to date: if `blog` starts calling a new service, the arrow
  appears.
- **Lookup by Trace ID**, at the top: paste a trace id from a log line and go straight to its
  trace.

### Reading a waterfall: what to look for

- **One long bar at the bottom of the tree:** that one step is slow (a query, an outside call).
  Section 1's example, and the `mysql` bar in the screenshot above.
- **Many short bars one after another, all the same:** an "N+1" problem: one query per item in a
  loop, where one query for all items would do. Common with ORMs: 20 comments, 20
  `SELECT author` queries. The thirteen `GetDriver` bars in the screenshot are this pattern.
- **Bars one after another that could overlap:** calls made in sequence (`await a(); await b();`)
  that don't depend on each other and could run at the same time (`Promise.all`).
- **A gap with no child bars:** time spent in the service's own code, or waiting for something
  that isn't instrumented.
- **A red span:** its status is `Error`; its events usually hold the exception.

### Where it would run in AWS

Jaeger is the local tool. In AWS, the same OTLP output can go to an ADOT Collector, which sends it
to **AWS X-Ray**, AWS's own tracing backend: no Jaeger to run or store data for, and pay per trace
recorded and read. Grafana Tempo is the other common choice, cheap to store at large scale because
it keeps traces in object storage such as S3. The services' code stays the same in each case; only
the address they send to changes.

## 4. Compared with the alternatives

| Option                                        | What you get                                                                 | Why not here (or not only this)                                                   |
| --------------------------------------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| **Logs with a correlation id only**           | Every line of one request, in every service. We already have it              | No durations, no tree, no "what ran at the same time". Fine for one service, weak for many |
| **A vendor's agent** (Datadog, New Relic, Dynatrace) | Install one package, get traces, metrics and dashboards with little setup | Their own libraries and formats: switching vendors means changing every service. Paid. Most of them accept OpenTelemetry today anyway |
| **Zipkin**                                    | The older open-source tracing backend, from Twitter                           | Works, but Jaeger is the more active project and speaks OTLP natively              |
| **Sentry performance monitoring** (M4 PR 10)  | Sentry can also record traces, next to its error reports                     | We use Sentry for errors. Its free plan's tracing quota is small, and OpenTelemetry keeps us vendor-neutral |
| **OpenTelemetry + Jaeger** (chosen)           | A standard every backend accepts; Jaeger is free and runs in one container    | One more container locally, and spans are lost when it restarts                   |

The deeper choice is between **a standard** (OpenTelemetry, with any backend) and **a vendor's
own agent**. The industry moved to the standard: Datadog, New Relic, Grafana, AWS and Google all
accept OTLP. So the services are instrumented once with OpenTelemetry, and the backend becomes a
setting.

## 5. How this project uses it

Only the gateway is traced so far; every later service gets the same setup when it is created.
The decisions and their alternatives are in [ADR 0019](../decisions/0019-tracing.md) (tracing)
and [ADR 0020](../decisions/0020-tail-sampling.md) (which traces are kept), and the exact order of
the startup and shutdown steps is in the [gateway lifecycle](../lifecycle/gateway.md), step 0.

### The pieces

| File                                                    | What it does                                                                                       |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `compose.yaml`, service `jaeger`                        | Runs Jaeger locally: UI on port 16686, OTLP receiver on port 4318, spans in memory. Sets `TRACE_SAMPLE_PERCENT` (100 by default) |
| `docker/jaeger/config.yaml`                             | Jaeger's own config: the receiver, the storage, the UI and the tail-sampling rules                 |
| `scripts/stack.sh`                                      | Sets `TRACE_SAMPLE_PERCENT=10` for the prod-like mode                                              |
| `.env.example`, `OTEL_EXPORTER_OTLP_ENDPOINT`           | Where to send spans. Unset means tracing is off                                                    |
| `libs/config`, `tracingEnvSchema`                       | Checks that the endpoint is an `http://` or `https://` URL with a host                             |
| `libs/observability/src/lib/tracing/start-tracing.ts`   | `startTracing`: the loader hook, the SDK, the three instrumentations, the batch processor          |
| `apps/gateway/src/instrumentation.ts`                   | Reads the config and calls `startTracing` if the endpoint is set. Node loads it with `--import`    |
| `libs/observability/src/lib/logging/logger.ts`          | The `mixin` adds `traceId` and `spanId` to log lines written inside a span                         |
| `libs/observability/src/lib/correlation/correlation-middleware.ts` | Puts the correlation id on the request's top span as `blog.correlation_id`              |
| `apps/gateway/src/main.ts`                              | Closes the SDK last in the shutdown, which sends the spans still waiting                           |

### One request, span by span

This is the trace Jaeger shows for one `GET /api/v1/no-such-route` to the gateway, a path with no
route, so it ends in our 404 handler:

```
GET                                  the request itself (HTTP instrumentation): the root span
├─ middleware - <anonymous>          one span per middleware (Express instrumentation), in the
├─ middleware - <anonymous>          order app.ts registers them
├─ middleware - result
├─ middleware - corsMiddleware
├─ middleware - <anonymous>
├─ middleware - <anonymous>          the rate limiter ...
│  └─ redis-EVALSHA                  ... and the Redis command it sent (Redis instrumentation)
├─ middleware - jsonParser
└─ middleware - <anonymous>
```

A request to a route that exists has two more spans at the end, `router - /` and
`request handler`, and its root span carries the route's name, for example `GET /api/v1/health`.

What to notice:

- **The root span is called `GET`, without a path,** because no route matched. For a request that
  reaches a route, the Express instrumentation adds the route to its name: `GET /api/v1/health`.
  It uses the route pattern, never the real URL: a post page would be `GET /api/v1/posts/:id`, not
  one name per post id. Jaeger groups spans by name, and a million different names (high
  [cardinality](glossary.md#cardinality): a large number of different values) would make that grouping useless.
- **`<anonymous>`** is a middleware written as an arrow function: the instrumentation names each
  span after the function's name, and an arrow function assigned nowhere has none. The spans are
  still in the right order, so you can tell them apart by position.
- **`redis-EVALSHA`** is the rate limiter's Lua script. Its `db.query.text` attribute is just
  `EVALSHA`: the arguments (the script's hash and the key with the client's IP address) are left
  out on purpose.
- **The health probes are missing**, also on purpose: Docker asks `/health/ready` every few
  seconds, and those traces would bury the real ones.

### From a user's report to the trace

Ana uses the blog and gets an error page. She sends the support address the code shown on it,
which is our correlation id: the `X-Request-Id` header, also in the error's `instance` field
(`urn:uuid:0199a8f2-...`). Ben, the developer, has two ways in:

- **Jaeger first:** Search, service `gateway`, Tags `blog.correlation_id=0199a8f2-...`. He sees the
  waterfall of Ana's exact request, and which step failed or took long.
- **Logs first:** he searches the logs for `correlationId = 0199a8f2-...` and finds the
  `request completed` line. It carries a `traceId`; he pastes it into Jaeger's Lookup by Trace ID.

Either way he lands on the same trace and the same log lines. That is why both ids exist and
each one points at the other (section 2, "Traces and logs together").

### Which traces are kept

The gateway sends every span. Jaeger decides, per whole trace, whether to store it: tail sampling
(section 2), set up in `docker/jaeger/config.yaml`. A trace is kept if **any** of three rules says
so:

| Rule                | Keeps                                        | Why                                              |
| ------------------- | -------------------------------------------- | ------------------------------------------------ |
| `errors`            | a span with HTTP status 500 to 599           | server failures, what traces are mostly for      |
| `slow`              | the whole trace took longer than 500 ms      | latency problems                                 |
| `share-of-the-rest` | `TRACE_SAMPLE_PERCENT` of all other traces   | a picture of what a normal request looks like    |

`TRACE_SAMPLE_PERCENT` is 100 in `npm run dev`, so Ben sees every request while he debugs, and
10 in `npm run stack`, like production would. The share is chosen by hashing the trace id, so all
spans of one trace get the same answer.

How one trace goes through it:

```
gateway                 Jaeger
───────                 ──────
request ends
spans wait up to 5 s ─► spans arrive, held in memory
(batch processor)       root span (GET) arrived? wait 1 s more   (at most 5 s after the first span)
                        any rule says keep?
                          yes ─► stored, searchable in the UI
                          no  ─► dropped, gone for good
```

So a request shows up in the UI 1 to 6 s after it ended. The root span (the request's top span)
ends last, which is why its arrival is the signal that the trace is complete.

**Why "error" is the HTTP status, not the span status.** OpenTelemetry spans have their own status,
and `ERROR` sounds like the obvious rule. But the Express instrumentation marks a middleware span
`ERROR` whenever the middleware calls `next(err)`, and our 404, 400 and 401 responses all do (they
are `AppError`s). A Redis span is `ERROR` on `NOSCRIPT`, a harmless retry after Redis restarts.
With that rule, every 404 would be kept, and a bot trying 10,000 random URLs would store 10,000
traces. 4xx are the caller's mistakes, so they count as normal requests.

What this means for Ana and Ben in prod-like mode: if Ana's error page was a 500, its trace is
always there. If it was a 404, there is a 9 in 10 chance it was dropped, and Ben finds the request
through the logs instead. Its log line still carries a `traceId`; it just leads nowhere in Jaeger.
The logs are the full record, the traces a sample.

### With tracing off

Without `OTEL_EXPORTER_OTLP_ENDPOINT`, `instrumentation.ts` starts nothing. No library is patched,
and the OTel API calls in our code (`trace.getActiveSpan()`, `getRPCMetadata(...)`) find no SDK
and do nothing. Log lines have no `traceId`. The unit tests, CI and a developer without Jaeger all
run this way.

### When the gateway stops

Finished spans wait in the batch processor and go out every 5 s. A deploy stops the gateway with
`SIGTERM`, usually less than 5 s after its last requests, so those spans are still waiting. The
shutdown closes the HTTP server first (the last requests finish), then Redis, then the SDK, whose
`shutdown()` sends everything still waiting. Its send may take 2 s at most, so the whole stop
stays inside the 10 s deadline. A process killed with `SIGKILL` (or by running out of memory)
loses those last spans; its log lines are already written.

### How it is tested

| Test                                     | What it proves                                                                                   |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `start-tracing.spec.ts` (unit)           | Spans go to `<endpoint>/v1/traces` as protobuf, and `shutdown()` sends them. A small HTTP server stands in for Jaeger |
| `correlation-middleware.spec.ts` (unit)  | The correlation id lands on the request span; with no span, nothing breaks                     |
| `logger.spec.ts` (unit)                  | Log lines inside a span get its ids; outside one, none                                           |
| `tracing.integration.spec.ts` (gateway)  | The real gateway, started with `--import`, against a real Redis and a real Jaeger: the trace arrives even after an immediate stop, the log line has its trace id, Redis spans have no arguments, probes are not traced, and tracing off works |
| `tail-sampling.integration.spec.ts` (observability) | Two real Jaegers started with `docker/jaeger/config.yaml`, at 0% and 100%: a 5xx and a slow trace are kept at 0%, a normal one is dropped at 0% and kept at 100% |

The gateway's integration test exists because the most important behaviour only appears in the
real process: without `--import`, nothing is patched, and no unit test would notice. The
tail-sampling test sends made-up spans from the test itself, because what it tests is the config
file. Proving that a trace was dropped needs a trick: a search that finds nothing proves little
(Jaeger could be broken), so the test sends a 503 marker along and waits until the marker is
found. Then Jaeger works and has decided, and the missing normal trace really was dropped.

### What comes later

- **M6, gRPC:** the gRPC instrumentation carries `traceparent` in gRPC metadata, so a request from
  the gateway to `blog` and `users` is one trace across three services. Prisma's instrumentation
  adds a span per SQL query.
- **M10, SQS:** a message is not an HTTP call, so the trace context has to ride along in the
  message (as message attributes). Then the `worker`'s spans join the trace of the request that
  caused the event.
- **M15, several Jaegers or Collectors:** tail sampling needs every span of a trace in the same
  instance. With more than one, a first layer of Collectors with the load-balancing exporter routes
  spans by trace id (interview question in section 8).
- **M14, metrics:** request rate, error rate and latency, with Prometheus and Grafana.
- **Redis without patching, maybe one day.** node-redis 6.4 already announces each command itself
  on Node's [`diagnostics_channel`](glossary.md#diagnostics-channel) (a built-in way for a library
  to publish events that other code can subscribe to). An instrumentation that listens there needs no patching and no loader hook.
  Ours, `instrumentation-redis` 0.75, does not use it yet: it still patches the module.

## 6. Pitfalls we hit

The full list, each with its fix, is in [technologies.md](../technologies.md) under OpenTelemetry.
These are the ones worth telling in an interview, because each one fails silently:

- **No `--import`, no traces.** The service runs normally and sends nothing. ESM loads every
  module of `main.ts`'s import tree before running any of them, so the SDK must start from a file
  Node loads earlier. We need it in three places (`nx serve`, the Dockerfile, the VS Code debug
  config), and one forgotten place looks like a working service.
- **Failed sends are silent.** A wrong URL or a stopped Jaeger gives no error and no log line. You
  check tracing by looking for a trace, never by the absence of errors.
- **Defaults that send more than you asked for.** The SDK also started metrics and logs exporters
  and posted to URLs Jaeger doesn't have. And the Redis instrumentation recorded whole commands,
  keys included, by default. Read what an SDK turns on, not just what you configured.
- **Timeouts longer than the shutdown.** The default export timeout (30 s) is longer than our 10 s
  shutdown deadline. With a receiver that doesn't answer, the deadline kills the process first,
  and the last spans are lost anyway.
- **Code from older examples.** In version 3.x, `sdk-trace-base` became `sdk-trace`, and
  `BatchSpanProcessor` takes one options object. Most examples online show the 2.x form, which
  fails the typecheck and, run anyway, crashes on the first send.
- **A config typo that drops every normal trace.** In Jaeger's config, a misspelled settings block
  under a policy (`probalistic:` for `probabilistic:`) passes `jaeger validate`, and the policy runs
  with no settings: a 0% share. Errors and slow traces still appear, so it looks like it works. Only
  a test that expects a normal trace at 100% notices.
- **"Error" that means every 4xx.** A sampling rule on the span status `ERROR` sounds right, but
  the Express instrumentation sets it on every `next(err)`, so every 404 would be kept. We read the
  HTTP status instead (500 to 599).

## 7. The settings we chose

| Setting                         | Our value                              | Default                    | Why                                                                                          |
| ------------------------------- | -------------------------------------- | -------------------------- | -------------------------------------------------------------------------------------------- |
| Where to send                   | `<OTEL_EXPORTER_OTLP_ENDPOINT>/v1/traces`, protobuf over HTTP | read from `OTEL_*` by the SDK | Passed in code, so `libs/config` stays the only place that reads the environment |
| Service name                    | `gateway`                              | `unknown_service:node`     | The name in Jaeger's service list; with the default, every service would look the same       |
| Batch: how often, how many      | every 5 s, up to 512 spans per send    | the same                   | The defaults suit us. The queue holds 2048 spans; beyond that, new spans are dropped         |
| Timeout of one send             | 2 s (exporter and processor)           | 10 s and 30 s              | Stays inside the 10 s shutdown deadline                                                      |
| Sampling in the SDK (head)      | every trace                            | the same                   | Jaeger decides at the tail, so it must see every span                                        |
| Sampling in Jaeger (tail)       | every 5xx, every trace over 500 ms, `TRACE_SAMPLE_PERCENT` of the rest | none: every trace kept | 100% in `npm run dev`, 10% in `npm run stack` (ADR 0020)                  |
| Sampling decision               | 1 s after the root span, at most 5 s   | 30 s, no root-span rule    | A trace shows up within seconds; the root span ends last, so the trace is complete by then   |
| Instrumentations                | HTTP, Express, Redis                   | none                       | Only what we use; the "auto" bundle patches dozens of libraries and adds noise               |
| Health probes                   | not traced                             | traced                     | They would bury the real requests                                                            |
| Redis command text              | the command name only                  | the whole command, values masked | Keys hold IP addresses and, from M5, session ids                                      |
| Redis outside a request         | not traced (`requireParentSpan`)       | traced                     | Startup commands would each be a trace of their own                                          |
| Metrics and logs exporters      | off                                    | on                         | Jaeger stores traces only; logs go through pino; metrics come in M14                         |

## 8. Interview questions

**What is the difference between a trace and a span?**
A span is one timed step: a request, a database query, a call to another service. A trace is all
the spans of one request, across every service, linked by parent ids into a tree. They share one
trace id.

**How does a trace continue into the next service?**
Context propagation: the caller adds a `traceparent` header (W3C Trace Context) with the trace id,
its own span id and the sampling flag. The receiving service's instrumentation reads it and
creates its spans as children. Over gRPC it travels in metadata; over a queue, in message
attributes.

**Why must the SDK start before the application code?**
It works by patching libraries (`http`, `express`, the Redis client) when they are loaded. A
library loaded before the SDK starts is never patched. In ESM all imports load before any code
runs, so the SDK goes into its own file, preloaded with `node --import`.

**How do you connect logs and traces?**
Write the trace id and span id into every log line written inside a span (we do it in pino's
`mixin`). Then a log line leads to its trace, and a trace's id finds its log lines. We also put
our own correlation id on the trace as an attribute, because it is the id users see.

**Head sampling or tail sampling?**
Head sampling decides at the start of a trace, usually by chance ("keep 10%"): cheap, but it
throws away most of the rare failing requests. Tail sampling decides after the trace is complete
("keep every error and every slow trace"), so it keeps the interesting ones, but something must
hold all spans of a trace in memory until it ends. The production catch: with several Collectors
behind a load balancer, the spans of one trace land on different Collectors, and none of them
sees the whole trace. You add a first layer that routes by trace id (the Collector's
load-balancing exporter), so every span of one trace reaches the same Collector.

**With tail sampling, what does the SDK sample?**
Nothing: it sends 100%. The tail sampler can only keep what it receives. If the service dropped 90%
at the start, the errors among them would be gone before anyone knew they were errors. The cost of
sending everything is network to the Collector; the saving is in storage.

**What does tail sampling cost, and how long does it wait?**
Memory: every trace's spans are held until the decision. And delay: a trace appears only after it.
The Collector's default wait is 30 s after the first span. We decide 1 s after the root span
arrives (at most 5 s), because the root span ends last. Wait too short, and spans that arrive late
(a slow service, a big batch) miss the decision and are judged on their own.

**Which traces would you keep?**
Every server error (5xx), every trace slower than a threshold, and a small share of the rest, so
you still know what normal looks like. Not "every span with status ERROR": instrumentations set it
for handled cases too (Express on every `next(err)`, so every 404), and client errors from bots
would flood the store.

**The sampler config passes validation, but normal traces stopped appearing. Where do you look?**
At the names in the config. Validation checks the shape, not every key: a misspelled settings block
under a policy is ignored, and a percentage policy with no settings means 0%. Errors and slow traces
still show up, which hides it. A test that sends a normal span at 100% and expects it catches it.

**What happens to spans when a container stops?**
They wait in a batch in memory, so a plain exit loses up to a few seconds of them. On `SIGTERM`
the service must flush them (`sdk.shutdown()`) after the last requests finish and before it
exits, with a send timeout short enough to fit the shutdown deadline. On `SIGKILL` they are lost.

**What should never be in a span?**
Secrets and personal data: passwords, tokens, session ids, full SQL with values, request bodies.
Traces are usually readable by every developer and kept for weeks. Example from this project: the
Redis instrumentation records the command's keys by default, and our keys hold IP addresses and
session ids, so we record the command name only.

**Why is the span named `GET /posts/:id` and not `GET /posts/123`?**
Cardinality. Backends group and count spans by name. One name per route gives a handful of groups
with useful statistics; one name per URL gives millions of groups with one span each, and can make
the backend slow or expensive. The real id can go in an attribute if needed.

**Does tracing slow the service down?**
A little. Creating a span costs microseconds; sending is done in the background in batches, so no
request waits for the backend. Without an SDK, the API calls do nothing at all. At high traffic,
sampling limits the cost of sending and storing.

**When do you need a Collector?**
When you want to change where telemetry goes without redeploying services, send to several
backends, drop or clean data centrally (health checks, personal data), or do tail sampling. For one
machine sending to one backend, like here, the services can send straight to Jaeger.

**Why OpenTelemetry and not a vendor's agent?**
It is the standard every major backend accepts, so the code is instrumented once and the backend
is a setting. A vendor's agent is quicker to start with, but switching vendors means changing
every service.
