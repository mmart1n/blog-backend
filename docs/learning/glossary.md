# Glossary

Words used in the `docs/learning/` files, in plain language with an example. Shared by every
technology, so a word is explained once. Alphabetical. The other files link to the headings here.

### Access token

A short-lived token (often an hour) that a program sends with an API call to prove which user the
call is for. In this project only the gateway holds it, never the browser.

### ACL

Access control list: a list of users and what each may do. In Redis: user `gateway` may run normal
commands but not `FLUSHALL` (delete everything).

### Ack

Short for acknowledge: a consumer telling a queue "I finished this message, you may delete it".
Until then the queue keeps it, so a crash does not lose it.

### AOF

Append-only file: Redis's diary. Every write command is added to the end of a file, and after a
restart Redis replays the diary to rebuild its data.

### App client

Cognito's word for one application that may use a user pool. It has an id and, for apps that run on a
server, a secret. Not a person and not a browser: here it is the gateway.

### Async replication

The primary answers "OK" to the client first, and sends the change to its replicas a moment later.
Fast, but if the primary dies in that moment, the change never reaches them and is lost.

### Atomic

Happens completely or not at all, with nothing else able to run in the middle. Two gateways calling
`INCR` at the same moment always end with +2, never +1.

### Authentication

Finding out **who** someone is, for example by checking a password. When it fails, the HTTP answer is
`401`. Like showing your passport.

### Authorization

Deciding **what** a known person may do: Ann may edit her own comment, not Bob's. When it fails, the
HTTP answer is `403`. Like a boarding pass: the airport knows who you are, but this is not your plane.

### Autoscaling

Starting and stopping instances of a service automatically, by a rule. For example: "when more than
1,000 messages wait in the queue, add a worker instance, up to 10; when the queue is empty, go back
to 1". Redis and SQS never do this themselves; the platform that runs the containers does:

- **by hand:** `docker compose up --scale worker=3` starts three worker containers;
- **Kubernetes:** the Horizontal Pod Autoscaler (on CPU, or on queue length with the KEDA add-on);
- **AWS ECS:** service auto scaling, which can watch an SQS queue's length;
- **AWS Lambda** with SQS: AWS runs more copies by itself as messages arrive, no rule needed.

### Availability zone

One AWS data centre (or a group of them) inside a region, with its own power and network.
`eu-central-1` (Frankfurt) has three. Copies spread across zones survive a fire or a power cut in
one of them. Often shortened to AZ.

### Backoff

Waiting longer after each failed retry: 50 ms, 100 ms, 200 ms, ... up to a cap. Gives a struggling
server time to recover instead of hammering it.

### Backup

A copy of the data saved somewhere else (for ElastiCache: in S3), so it can be restored after a
disaster or a mistake, for example someone running `FLUSHALL`.

### BFF

Backend for frontend: a server that works for one frontend. It keeps the user's tokens and calls the
other services, and the browser gets only a cookie. Our gateway plays this role.

### Breadcrumb

In error reporting: one entry in the short trail of what happened just before an error, such as
"log line: cache miss", "HTTP GET users-service: 200", "query: SELECT post". Shown with the error,
so you see the steps that led to it. Named after the trail of crumbs in the fairy tale.

### Brute force

Trying many passwords (or codes) until one works. The usual defence is a limit on attempts.

### Business logic

The steps and rules that make up what the application does, without the technical parts around them.
"Only the author may edit a comment" is business logic; "answer with status 200" is not. It belongs
in a [service](#service).

### Cache

A copy of data kept somewhere faster, so the slow source (a database, another service) is asked
less often. It may be slightly out of date, and losing it is fine: it can be rebuilt.

### Cache-aside

The common cache pattern: look in the cache; if the value is missing, read the database and put the
result in the cache with a TTL.

### Cache stampede

A popular cache entry expires, and many requests miss it at the same moment, so all of them hit the
database at once.

### Cardinality

How many different values something can have. `http.response.status_code` has low cardinality (a
few dozen codes); a user id or a full URL with ids in it has high cardinality (millions). Tracing
and metrics backends index values, and each new value costs memory, so high-cardinality values
make them slow and expensive when used as something to search or group by.

### Claim

One fact inside a token, such as `sub` (the user's id) or `exp` (when the token expires).

### Client

Whoever sends the request; the server is whoever answers. The word depends on which conversation you
mean, so the same program can be both:

- In HTTP, the **browser** (our Angular app) is the client and the gateway is the server.
- In Redis, the **gateway** is the client and Redis is the server. Inside the gateway, the
  `node-redis` object holds the connection and sends `GET`, `SET` and so on; it's called "the Redis
  client".

So the gateway is a server to the browser and a client to Redis. These docs say which one they mean.

### CloudWatch

AWS's monitoring service: graphs of metrics (memory, CPU, errors) and alarms when they cross a line.

### Cluster (Redis Cluster)

Several Redis primaries that together hold one dataset, each holding a part of the keys (see
sharding and hash slot). Used when the data or the traffic is too big for one server. The client
must be cluster-aware, so it sends each command to the server that holds that key.

### Collector

The OpenTelemetry Collector: a separate program that receives telemetry from many services,
changes or filters it, and forwards it to one or more backends. Like a post office sorting
centre: every service drops its parcels at the same address, and the centre decides where each
one goes.

### Connection

An open network line between a client and a server (a TCP connection). Opening one is slow, so
clients keep it open and send many commands through it.

### Connection pool

A set of already-open [connections](#connection) to **one** target, which the code borrows and gives
back instead of opening a new connection per request. One pool per target: talking to three
servers means three pools.

Why: opening a connection costs a TCP handshake, then [TLS](#tls), then logging in, which can be
several [round trips](#round-trip) before the first query. The server also has limits: PostgreSQL
allows 100 connections by default, and each one costs it memory.

| Pool                            | One pool per                     | Example                                                                                                                 |
| ------------------------------- | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Browser (you know this one)     | origin (scheme + host + port)    | Chrome keeps up to 6 connections per origin over HTTP/1.1: the queued requests you see in the Network tab               |
| Node `fetch` / `http.Agent`     | origin                           | Calls to `api.a.com` and `api.b.com` use two separate pools                                                             |
| Prisma (PostgreSQL)             | database URL                     | Opens a handful of connections at startup and reuses them                                                               |
| node-redis                      | Redis URL                        | No pool by default, just **one** connection (see below)                                                                 |

How it's managed, in this order:

1. **Borrow:** a query asks the pool for a free connection.
2. **Wait if all are busy:** the request waits in a queue. If it waits too long (the acquire
   timeout), it fails, so a slow database can't make requests hang forever.
3. **Use and give back:** after the query the connection returns to the pool, still open, for the
   next request.
4. **Housekeeping:** a maximum size, idle connections closed after a while, dead ones thrown away
   and replaced.

You rarely write this yourself: Prisma and `fetch` do it, and you only set the size.

Two classic mistakes:

- **Too many in total:** pool size × number of [instances](#instance) must stay under the server's
  limit. 4 instances × 30 connections = 120, more than PostgreSQL's default 100, so some are
  refused.
- **Leaks:** borrowing a connection and never giving it back, for example when an error skips the
  release. The pool slowly empties and every request ends up waiting.

Why node-redis needs only one connection: Redis answers commands in the order they arrive, and very
fast, so commands from many requests can share one connection, one after another, and the answers
come back in the same order. One connection handles tens of thousands of commands a second. You
need a second connection, or a pool (`createClientPool`), only when a command ties the connection
up: `SUBSCRIBE`, a blocking read such as `XREADGROUP BLOCK`, or `WATCH`, whose state belongs to the
connection.

### Consumer

A program that reads messages from a queue or stream and does the work they describe, for example
our worker sending an email.

### Consumer group

Several instances that ask a Redis stream for messages under the same group name, and so share the
work: each message is given to only one of them. Redis doesn't divide the messages in advance; each
member takes the next one whenever it's free. Full story, with crashes and scaling:
[Streams, in the Redis doc](redis.md#what-lives-where).

### Context

In OpenTelemetry: "what is going on right now" for the piece of code that runs, mainly the
active span. Kept in `AsyncLocalStorage`, so each request sees its own, even though hundreds run
at the same time on one thread. A new span takes the active one as its parent.

### Context propagation

Passing the trace id from one service to the next inside the request itself, so both services'
spans end up in one trace. For HTTP it's the `traceparent` header; for gRPC, the metadata; for a
queue message, its attributes. Like a relay race baton: without it, the next runner starts a new
race.

### Controller

The function that handles one address of the API. It checks the request, calls a [service](#service)
and builds the answer: status, body, cookies. More in
[Controllers and services](controllers-vs-services.md).

### Cookie

A small named value that a server asks the browser to keep. The browser sends it back by itself with
every later request to that site.

### Copy-on-write

After a fork, the original and the copy share the same memory until one of them changes a piece of
it; only then is that piece really copied. So a fork is cheap at first and costs more memory the
more data changes while it runs.

### Credential stuffing

Trying email and password pairs that were stolen from another site. It works on people who use the
same password everywhere.

### CSRF

Cross-site request forgery: another site makes your browser send a write to our site, and the browser
adds our cookie by itself. The other site never sees the cookie or the answer; the write itself is
the damage.

### Cursor

A bookmark that says where to continue. `SCAN 0` returns some keys and cursor `17`; `SCAN 17`
continues from there. The same idea as our comment pagination's `nextCursor`.

### Dead-letter queue

A second queue where a message is moved after it failed too many times, often called a DLQ. It
stops a message that can never succeed from being retried forever, and keeps it safe until a human
has looked at it. A story with four actors: **the gateway** (puts messages in the queue), **SQS**
(the queue), **the worker** (does the work) and **you** (the developer).

| Step | Who              | What happens                                                                                                 |
| ---- | ---------------- | ------------------------------------------------------------------------------------------------------------ |
| 1    | Gateway → SQS    | A user registers. The gateway puts a message in the `emails` queue: "send a welcome email to user 42"      |
| 2    | Worker           | Takes the message, but a bug makes it crash on this user's data. It never confirms the message              |
| 3    | SQS              | After the visibility timeout the message reappears, and the worker tries again. It crashes again, 5 times in a row |
| 4    | SQS              | After the 5th failure (a setting on the queue) SQS moves the message to a second queue, `emails-dlq`. The worker stops wasting time on it, and the other emails keep flowing |
| 5    | CloudWatch → you | An alarm watches `emails-dlq`: "more than 0 messages". It sends you an email                                |
| 6    | You, in AWS      | You log in to the AWS console (the AWS website), open the SQS page, pick `emails-dlq` and press "Poll for messages". You see the stuck message's content (the JSON the gateway sent) and how many times it was tried. Now you can find the bug |
| 7    | You              | You fix the bug and deploy the worker                                                                       |
| 8    | You, in AWS      | On the same page you press "Start DLQ redrive": SQS moves the stuck messages back into `emails`            |
| 9    | Worker           | Takes the message again, this time with the fixed code. User 42 gets the email                             |

Steps 6 and 8 can also be done from a terminal with the AWS command line tool (`aws sqs
receive-message` to read, `aws sqs start-message-move-task` to move them back), which is handier
for hundreds of messages or in a script.

### Diagnostics channel

Node's built-in noticeboard for libraries (`node:diagnostics_channel`). A library posts a message
on a named channel whenever something happens, for example node-redis on `node-redis:command`:
"I am sending `GET`", then "the answer came back". Any other code can subscribe to that channel
and react, here by starting and ending a span. Nobody has to change the library's code to watch
it, which is the difference from [monkey patching](#monkey-patching), where a tracing tool
replaces the library's functions with its own wrapped copies. If nobody subscribes, posting costs
almost nothing.

### DSN

Data source name: in Sentry, the address a project receives errors at, such as
`https://<key>@o123.ingest.de.sentry.io/456`. The key in it can only send events, not read them,
but anyone with it can send fake ones, so we keep it out of the repo.

### Endpoint

The address clients connect to, host and port: `my-cache.abc123.euc1.cache.amazonaws.com:6379`.

### Envelope

The body of one HTTP request the Sentry SDK sends to Sentry. Like a letter: the address on the
outside, the content inside. It is plain text, one small JSON object per line. For one error, three
lines:

```
{"event_id":"9f2c...","sent_at":"...","dsn":"https://...@o1.ingest.de.sentry.io/2"}
{"type":"event"}
{"exception":{...},"tags":{"service":"gateway","correlationId":"01a2..."},"environment":"local"}
```

The first line says which event and where to, the second what kind of item follows (an error
event), the third is the error itself. One request can carry several items, each with its own
`type` line. Our tests fake the transport and read the third line, to see exactly what would have
been sent.

### ETag and If-Match

HTTP's way to do optimistic locking, between a browser (an Angular app) and an API server; Redis is
not involved. Nothing is automatic: your Angular code keeps the tag and sends it back when the user
saves. Three actors: **you** (your browser), **a colleague** (another browser) and **the server**.

| Time  | Who                | What happens                                                                                   |
| ----- | ------------------ | ---------------------------------------------------------------------------------------------- |
| 10:00 | You → server       | Your Angular app opens the edit form: `GET /posts/42`                                          |
| 10:00 | Server → you       | `200`, body `{ "title": "Old" }`, header `ETag: "v7"`. Your app fills the form and stores `"v7"` |
| 10:01 | Colleague → server | Your colleague saves the same post. The server now holds version `"v8"`                       |
| 10:05 | You → server       | You press Save: `PUT /posts/42`, header `If-Match: "v7"`, body `{ "title": "New" }`           |
| 10:05 | Server             | Compares: the current version is `"v8"`, you sent `"v7"`, so someone changed it meanwhile     |
| 10:05 | Server → you       | `412 Precondition Failed`. Nothing was saved, so your colleague's change is not overwritten    |
| 10:05 | Your app           | Catches the 412 and shows "This post was changed meanwhile. Reload?"                           |
| 10:06 | You → server       | Reload: `GET` gives `"v8"`; you redo your edit and save with `If-Match: "v8"`, and get `200`   |

Not the same as [If-None-Match](#if-none-match), which uses the same tag for caching.

### If-None-Match

HTTP caching with an ETag: the browser asks "send the data only if it changed since my copy". Unlike
`If-Match`, the **browser does it by itself**: your Angular code does nothing. Two actors: **your
browser** and **the server**.

| Time  | Who              | What happens                                                                                             |
| ----- | ---------------- | -------------------------------------------------------------------------------------------------------- |
| 10:00 | Browser → server | `GET /posts/42`                                                                                          |
| 10:00 | Server → browser | `200`, the full body (say 50 KB), header `ETag: "v7"`. The browser stores body and tag in its cache     |
| 10:05 | Browser → server | Your app asks for the same URL again. The browser adds `If-None-Match: "v7"` by itself                  |
| 10:05 | Server           | Compares: still `"v7"`, nothing changed                                                                  |
| 10:05 | Server → browser | `304 Not Modified` with headers only, **no body**: about 200 bytes instead of 50 KB. The browser hands your app the cached copy, and `HttpClient` sees a normal `200` |
| 10:10 | Browser → server | Same request again with `If-None-Match: "v7"`, but meanwhile the post was edited (`"v8"`)               |
| 10:10 | Server → browser | `200` with the new body and `ETag: "v8"`; the browser replaces its cached copy                          |

What it saves depends on how the server computes the tag:

- **Tag computed from the finished answer** (Express does this by default, on every response): the
  server still queries the database and builds the whole 50 KB in its own memory, computes the tag,
  sees it matches, and then **doesn't send** the body. It saves the network transfer, which matters
  on a slow phone connection, but not the server's work.
- **Tag from a stored version** (for example a `version` column on the post): the server checks
  "is post 42 still version 7?" with a tiny query, and answers `304` without building the answer at
  all. That saves the server's work too.

| Header          | Sent with                | Who adds it            | Question it asks                    | "No" answer               |
| --------------- | ------------------------ | ---------------------- | ----------------------------------- | ------------------------- |
| `If-None-Match` | `GET`                    | the browser, by itself | "Has it changed since my copy?"     | `304 Not Modified`        |
| `If-Match`      | `PUT`, `PATCH`, `DELETE` | your code              | "Is it still the version I edited?" | `412 Precondition Failed` |

### Event

In Sentry: one error as it was sent once, with its message, stack trace, tags and contexts. Many
events of the same bug are grouped into one [issue](#issue). (In messaging, an event is something
that happened, published for others to react to, such as `comment.created`.)

### Eviction

Redis deleting keys by itself to free memory when it reaches `maxmemory`, chosen by its
`maxmemory-policy`.

### Exporter

The part of the OpenTelemetry SDK that sends finished spans (or metrics, or logs) out of the
process, in a given format to a given address. The OTLP exporter sends them to Jaeger or a
Collector; the in-memory exporter keeps them in an array for tests.

### Factory

A function that builds an object and returns it, and gets everything the object needs as arguments.
Example: `createAuthService({ cognito, sessionStore, logger })`. A test calls the same function with
stand-ins instead of the real Cognito and Redis.

### Fail closed

When a check cannot run (because what it depends on is down), refuse the request. A bank vault stays
locked in a power cut. For anything where letting the wrong person in is worse than refusing
everyone.

### Fail fast

Report an error at once, instead of waiting a long time for something that is clearly not working.

### Fail open

When a check cannot run, let the request through as if it passed. A fire exit opens in a power cut.
For checks whose failure must not take the whole site down, such as a rate limiter.

### Failover

Replacing a dead server with a standby copy, automatically. For Redis: a replica is promoted to
primary and clients are pointed to it.

### Fingerprint

A short value computed from something, so that two things with the same fingerprint count as the
same. Sentry builds one per error, by default from the stack trace of your own code: two
`TypeError`s thrown at the same line get the same fingerprint and land in the same issue.

### Fork

The operating system making a copy of a running process. Redis forks to save a snapshot: the copy
writes the file while the original keeps serving clients.

### Fragmentation

Free memory broken into many small gaps that are too small to reuse, so a process uses more memory
than its data needs.

### Hash function

A function that turns any input (a key name) into a number, always the same number for the same
input, and spread evenly. `crc16("user:42") % 16384` gives, say, `6918`. It's how a hash table or a
cluster knows where a key lives without searching.

### Hash slot

In Redis Cluster, every key belongs to one of 16384 numbered slots, computed from the key name. Each
primary owns a range of slots, so it is clear which server holds which key.

### Hash table

A data structure for "find the value of this key" in one step, whatever the size: a hash function
turns the key into a position in an array, and the value sits there. JavaScript's `Map` and plain
objects are hash tables, and so is Redis's whole keyspace. Fast lookup, but no order.

### HMAC

A calculation that mixes a text with a secret and gives a short result. The same text and secret
always give the same result, and without the secret nobody can calculate it. So it proves "I know the
secret" without sending the secret. Example: the gateway sends Cognito a `SECRET_HASH`, Cognito
calculates the same with its own copy of the secret, and compares. The 6-digit codes of an
authenticator app are made with an HMAC too.

### Hot key

One key that a huge share of all traffic reads or writes, so the one server holding it is overloaded
while the others are idle.

### I/O

Input/output: reading or writing data outside the CPU, such as the network or a disk. Slow compared
with computing, so programs do other work while they wait for it.

### ID token

A token that tells an app who just logged in: user id, email, names. It is meant for that app, not for
calling APIs; that is the access token's job.

### Idempotent

Doing it twice has the same effect as doing it once. "Set status to paid" is idempotent; "add 10 to
the balance" is not. Important wherever a message or a job can run twice.

### Identity provider

A service that stores users, checks their passwords and tells other apps who logged in. Examples:
Cognito, Keycloak, Auth0, "Log in with Google".

### Instance

One running copy of a program: one [process](#process), usually in its own container. Two gateway
instances are two processes running the same code, usually behind a load balancer. Adding instances
is how a Node service scales.

### Instrumentation

Code that records telemetry (spans, metrics) about a program. Automatic instrumentation is a
package that does it for a library without changes to your code, for example one span per Express
request; manual instrumentation is spans you create yourself for your own work.

### Issue

In Sentry: one bug, as a group of all the [events](#event) with the same
[fingerprint](#fingerprint). It has a count, a first-seen and last-seen time, and a state
(unresolved, resolved, archived). You resolve and get alerted about issues, not single events.

### Jitter

A small random amount added to a delay or a TTL, so that many clients do not act at the same
millisecond. Retry after 1000 ms plus a random 0 to 200 ms.

### JWKS

JSON Web Key Set: a list of public keys at a public address. A service downloads it to check the
signatures of tokens from that issuer.

### JWT

JSON Web Token: a small piece of JSON with a signature. Anyone who has it can read it, nobody can
change it without breaking the signature, and it stays valid until the time written in it.

### Keepalive

Small probe packets sent on an idle TCP connection to check the other side is still there, so a
dead connection is noticed before the next real command fails.

### Latency

How long one operation takes, for example 0.3 ms for a Redis `GET`. Not the same as throughput.

### Lease

A lock that expires unless its holder keeps renewing it, like a rental contract you extend before it
runs out. If the holder dies, it stops renewing, and the lease ends by itself soon after.

### Linked list

A data structure where each element points to the next one. Adding or removing at either end is
instant, but finding the 500th element means walking 500 steps. Redis lists are built from linked
blocks, which is why `LPUSH` and `RPOP` are fast and `LINDEX` in the middle is slow.

### Load balancer

A server that spreads incoming requests over several instances of a service, and stops sending to
an instance whose readiness check fails.

### Lock

Here, a distributed lock: a flag in a shared place (Redis) that says "someone is doing this job", so
only one instance, across many machines, does it at a time.

### LRU and LFU

Two ways to choose which key to evict. LRU (least recently used) looks at **when** each key was last
read and deletes the one untouched for the longest. LFU (least frequently used) looks at **how
often** each key is read and deletes the least popular one.

### Lua

A small programming language that Redis can run inside the server. You send a script, and Redis
runs it as one atomic step, so it can read a value, decide, and write, with nothing else in between.

### Middleware

A function that runs before the [controller](#controller), usually for many routes. It can let the
request continue, or stop it with an error. Like an Angular route guard or HTTP interceptor, but on
the server. Example: `enforceSession` checks the session of every request that passes it.

### Monkey patching

Replacing a function of another module at runtime with your own version, which usually does
something extra and then calls the original. OpenTelemetry's instrumentations wrap
`http.Server`'s request handling this way to time every request. It only affects code loaded
after the patch is installed.

### Multi-AZ

Copies spread over several availability zones, so losing one zone does not lose the service.

### OAuth 2.0

A standard for letting one app act for a user at another service without getting the user's password,
for example "this app may read your calendar".

### Observability

How well you can tell what a running system is doing, and why, from what it reports about itself
(logs, metrics, traces), without adding new code first. "Is it slow, where, and why?" should be
answerable from the outside.

### OpenID Connect

Often shortened to OIDC. A layer on top of OAuth 2.0 that also says who the user is, with an ID token.
"Log in with Google" uses it.

### Optimistic locking

Do not lock in advance; instead, at save time, check whether someone else changed the data meanwhile,
and if so, cancel and retry. Like an HTTP `If-Match` header with an ETag. Redis does it with `WATCH`.

### OTLP

The OpenTelemetry Protocol: the standard format for sending telemetry over the network, over gRPC
(port 4317) or HTTP (port 4318). Jaeger, Grafana, Datadog and AWS all accept it, so a service that
speaks OTLP can send to any of them.

### Parameter group

ElastiCache's replacement for a config file: a named set of settings (`maxmemory-policy` and others)
attached to a cache.

### Percentile

A way to say how long most requests take. The number after the "p" says how many percent of the
requests are covered, and the value says how long they took at most. Example: 10 people open a post,
and their waiting times are sorted from fastest to slowest:

```
20  22  25  25  28  30  30  35  40  2000   (ms)
```

- **p50** (the median): count 5 of 10 from the left, 28 ms. Half of the people waited 28 ms or less.
- **p90:** count 9 of 10, 40 ms. 90% waited 40 ms or less.
- **p99** needs more measurements. With 1,000 requests, count 990 from the left. "p99 = 200 ms" means
  990 of them took 200 ms or less, and the 10 slowest took longer.
- **The average** is about 225 ms, which describes nobody: nine people waited 40 ms or less, and one
  waited 2 seconds.

Used to choose a timeout: a little above p99, almost all normal calls fit, and only the stuck ones
are cut off.

### Persistence

Also writing the data to disk, so it survives a restart. Memory alone is wiped when the process
stops.

### PII

Personally identifiable information: data that tells who a person is, such as a name, an email
address, an IP address or a user id. The law (GDPR in the EU) limits where it may go, so it must not
end up in logs, traces or error reports by accident.

### Pipelining

Sending several commands without waiting for each answer, then reading all the answers. Three
commands with 1 ms network time each take about 1 ms instead of 3. Not atomic: other clients'
commands can run between them.

### Primary

The one Redis server, in a group of copies, that accepts writes. Its replicas copy everything from
it. Older documentation calls it "master".

### Process

A running program, with its own memory that no other process can see. `node main.js` starts one
process. A container usually runs exactly one, so "one container", "one process" and "one
instance" mean the same thing in these docs. A process contains one or more [threads](#thread).

### Promotion

Turning a replica into the new primary, during a failover.

### Pub/sub

Publish/subscribe: a sender publishes a message to a named channel, and everyone subscribed to that
channel at that moment receives it. Nobody subscribed means nobody gets it, and it is not stored.

### Radix tree

A tree that stores keys by their shared beginnings, so `1700000000-1` and `1700000000-2` share one
branch for `1700000000-`. Compact for many keys that start alike, and they stay in order. Redis
streams use one, because stream ids start with a timestamp.

### Rate limiting methods

Fixed window: count per calendar minute. Sliding window: count over the last 60 seconds from now.
Token bucket: a bucket refills a few tokens per second, and each request takes one.

### RBAC

Role-based access control. Instead of giving permissions to each user one by one, you define roles
(or groups) with permissions, then put users in them. Like an Angular route guard that checks
"is the user an admin?" rather than a list of allowed user names. ElastiCache uses it to manage
Redis users through the AWS API.

### RDB

Redis's snapshot file: the whole dataset written to disk at once, every so often. Like a photo:
anything that changed after the photo was taken is not in it.

### Refresh token

A long-lived token with one use: asking the identity provider for a new access token. The provider can
cancel it, so it is the point where a login can be ended.

### Region

A geographic AWS location with several availability zones, for example `eu-central-1` (Frankfurt).

### Regression

A bug that was fixed and came back. In Sentry: a resolved [issue](#issue) that gets a new event is
reopened and marked as regressed, which is one of the most useful things to be alerted about.

### Release

One version of the code as it was deployed, usually named by its git commit id. Error reporting
uses it to say in which version a bug first appeared, and to match uploaded source maps to the code
that produced an error.

### Replica

A second (or third, ...) Redis server that keeps a live copy of the primary's data. It can answer
reads, and takes over if the primary dies.

### Repository

The only code that reads and writes one kind of data in the database, for example the users. The
[service](#service) asks it for "the user with this id" and doesn't know which query that needs. Not
to be confused with a Git repository, which holds the source code.

### Round trip

Sending a request and getting its answer back over the network. Inside one data centre about 0.2 to
1 ms, much longer than Redis needs to run a command.

### Sampling

Looking at a few randomly picked items instead of all of them, and deciding from those. A shop
checking the dates on 5 random yogurts instead of all 10,000. Much faster, and nearly as good as
checking everything.

In tracing, it means keeping only some traces: for example 10% of requests, decided at the start
(head sampling), or every trace with an error, decided at the end (tail sampling).

### SDK

Software development kit: the library a service provides for using it from your code. The
OpenTelemetry SDK records and sends spans; Sentry's SDK (`@sentry/node`) catches and sends errors.
It runs inside your process, and its settings decide what data leaves it.

### Self time

How long a span worked on its own: its duration minus the time covered by the spans under it. A
request span of 3000 ms whose child took 2990 ms has a self time of 10 ms: it was mostly waiting.
The span with the biggest self time is where the time really went.

### Semantic conventions

OpenTelemetry's fixed names for common attributes, so every library and backend means the same
thing by them: `http.request.method`, `http.response.status_code`, `http.route`, `db.system`.
Like agreed column names in a shared spreadsheet.

### Sentinel

Small watcher processes (usually three, so they can vote) that check a Redis primary. When it dies,
they promote a replica and tell clients the new address.

### Serverless

You do not choose or manage servers or their size. The provider adds and removes capacity by itself,
and you pay for what you use. Examples: ElastiCache Serverless, AWS Lambda.

### Service

The word has two meanings in these docs:

- **A part of the code:** the layer with the [business logic](#business-logic), such as
  `auth.service.ts`. It knows nothing about HTTP. More in
  [Controllers and services](controllers-vs-services.md).
- **A running program:** one of our apps, such as the gateway or the worker. Many of them together
  are called microservices.

### Session

A record on the server about one logged-in user on one device. The browser holds only its id. Deleting
the record ends the login.

### Session fixation

An attack: the victim is made to use a session id that the attacker already knows, and then logs in
with it. The cure is a new session id at every login.

### Sharding

Splitting data across several servers, each holding a part, when one server is too small. Redis
Cluster shards by hash slot.

### Signature

Proof that a text was written by the holder of a private key and not changed since. The matching
public key can check it but not make one.

### Single point of failure

One part whose failure stops the whole system. One Redis server holding all sessions is one: if it
dies, nobody can stay logged in.

### Skip list

A sorted linked list with extra "express lanes" that skip over many elements, so finding a position
takes few steps (like a tree) while staying simple to insert into. Redis sorted sets use one, which is
why "give me ranks 1 to 10" and "insert with this score" are both fast.

### Snapshot

The state of all the data at one moment, saved as a file. Redis's RDB file is one; ElastiCache
backups are snapshots.

### Source map

A file next to a compiled file (`app.js.map` next to `app.js`) that says which line of the compiled
code came from which line of the original (`app.js:150` from `app.ts:209`). With it, a stack trace
can name the TypeScript you wrote instead of the JavaScript that ran.

### Span

One piece of work in a trace, with a start and an end: handling an HTTP request, one Redis
command, one call to another service. It has its own id, the trace id, the id of its parent span,
a name and details (attributes). Drawn as one bar in a waterfall.

### Stack trace

The list of function calls that were running when an error was created, newest first. Each line (a
frame) names a function, a file, a line and a column, for example
`at loadConfig (apps/gateway/src/config.ts:46:10)`. The top frame is where the error was thrown;
the ones below are the calls that led there.

### Tag

In Sentry: a short key-value pair on an event, such as `service: gateway` or `correlationId:
0199...`. Tags are indexed, so you can search and filter by them, and Sentry shows how their values
are spread across an issue's events.

### Telemetry

The data a program sends about itself while it runs: logs, metrics and traces. From the Greek for
"measuring from far away", like a car's dashboard sent to the garage.

### Thread

A line of execution inside a [process](#process) that runs code one step after another; one thread
does one thing at a time. Threads of one process share its memory. A Node process has:

- **one main thread**, which runs all your JavaScript, like the browser's main thread running your
  Angular app;
- **the libuv thread pool** (4 threads by default, `UV_THREADPOOL_SIZE`), which Node uses by itself
  for slow work that has no asynchronous version in the operating system: `crypto.pbkdf2`, file
  system calls, `zlib`, `dns.lookup`. Your JavaScript never runs there; you only get the result back
  on the main thread. Network I/O (HTTP, Redis) does not use the pool at all;
- **`worker_threads`**, only if you create them (`new Worker('./heavy.js')`): extra threads that run
  your own JavaScript in parallel, for CPU-heavy work.

### Throughput

How many operations per second a system can do, for example 100,000 Redis commands per second.

### Thundering herd

Many clients doing the same thing at the same moment, for example every instance reconnecting the
instant Redis comes back, which overloads it again. Jitter spreads them out.

### TLS

The encryption behind HTTPS. `rediss://` is Redis over TLS, so nobody on the network can read the
password or the data.

### Trace

The timeline of one request across every service it touched: all its spans, connected into a tree
by their parent links, sharing one trace id. Like a parcel's tracking page: every stop, and how
long it waited at each.

### Transport

The part of an SDK that sends data over the network. Sentry's sends events over HTTPS in the
background, so reporting an error never waits for the network; tests swap it for a fake one that
only collects what would have been sent.

### TTL

Time to live: how long a key lives before Redis deletes it by itself. `SET k v EX 60` is gone after
60 seconds.

### User enumeration

Finding out which emails have an account, by comparing the answers for known and unknown ones. The
defence is to give the same answer to both.

### User pool

Cognito's word for one directory of users, with its own password rules and settings. Like a realm in
Keycloak.

### Vendor lock-in

Being tied to one company's product because leaving would mean rewriting a lot. Tracing with a
vendor's own library locks you in; tracing with OpenTelemetry doesn't, because every major vendor
accepts its format.

### Visibility timeout

SQS: while a consumer works on a message, the message is hidden from other consumers for this long.
If the consumer does not delete it in time (because it crashed), it becomes visible again and is
retried.

### WAF

Web application firewall: it stands in front of a website or API, reads every request, and blocks
the ones that match a rule. Example rules: "more than 1,000 requests in 5 minutes from one IP
address", or "the URL contains a piece of SQL". Like a guard at the gate who knows what trouble
looks like, but not who lives in the house: it doesn't know our users. AWS sells one called AWS WAF.
We don't use it, see [why not let AWS do it?](redis.md#why-not-let-aws-do-it)

### Waterfall

The usual picture of a trace: one horizontal bar per span, indented under its parent, its length
showing how long it took. Bars that overlap ran at the same time. Like the Network tab in the
browser's DevTools, across several programs.

### Worker

Three different things share this word; these docs mean the first one unless they say otherwise:

| "Worker"                        | What it is                                                                                     |
| ------------------------------- | ---------------------------------------------------------------------------------------------- |
| Our `worker` service            | `apps/worker`, a microservice like `blog` that consumes queues and runs scheduled jobs. "Worker 1" and "worker 2" are two **instances** of it: two processes, two containers |
| `worker_threads`                | A Node module: extra threads inside one process that run your own JavaScript, created by you   |
| The thread pool                 | libuv's hidden helper threads (4 by default) that Node uses for `crypto.pbkdf2`, file access and so on; see [Thread](#thread) |

Example: the `blog` service on 2 containers is 2 instances, so 2 processes. Each has 1 main thread
plus 4 thread pool threads, and no worker threads unless the code creates them. As consumers of a
queue or stream it counts as **2**, one per process.

### VPC

Virtual private cloud: your own private network inside AWS. Servers in it are not reachable from the
internet unless you allow it.

### XSS

Cross-site scripting: an attacker's script runs inside our page, for example because a comment was
shown as HTML instead of text. It can then do whatever our own code can do there.
