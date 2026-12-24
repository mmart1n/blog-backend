# Node runtime: stopping, crashing and timeouts

How a service stops, what happens when it crashes, and how long it waits for slow clients. The rules are the same for every service, through shared helpers in `libs/http` (timeouts, shutdown) and `libs/observability` (crash handlers).

## Ways the app can stop

A **signal** is a short message from the operating system to a process.

| What happens | Who causes it | Can our code react? | Exit code | What we do |
|---|---|---|---|---|
| `SIGTERM` "please stop" | `docker stop`, Kubernetes, a deploy, `node --watch` on save | Yes | 0 if we stop cleanly (143 with no handler) | Graceful shutdown |
| `SIGINT` "interrupt" | Ctrl+C in the terminal | Yes | 0 if we stop cleanly (130 with no handler) | The same graceful shutdown |
| `SIGHUP` "terminal closed" | Closing the terminal window | Yes | 129 | Nothing: Node just stops. Only matters locally |
| `SIGKILL` "die now" | `kill -9`, Docker or Kubernetes when we are too slow, Linux when memory runs out | **No, never** | 137 | Finish before it comes |
| `uncaughtException` | An error was thrown and nobody caught it | Yes | 1 | Log at `fatal`, report to Sentry and wait for the send (at most 2s), exit 1 |
| `unhandledRejection` | A promise failed with no `catch` or `await` | Yes | 1 | The same as `uncaughtException` |
| `process.exit(n)` | Our own code | It is our code | `n` | Only at the end of a shutdown or a crash |
| Nothing left to do | No open server, timer or connection | Not needed | 0 | Does not happen while the server listens |

- **Exit codes:** 0 means "stopped as planned", anything else means "something went wrong". When a signal kills the process, the code is 128 + the signal's number. `SIGKILL` is 9, so 137.
- **Why a crash exits instead of carrying on:** after an error nobody expected, the process may be in a broken state, for example with a half-finished change in memory. A fresh process is safer, and Docker or Kubernetes can start one.
- **Why a crash waits for Sentry, but only 2s:** reporting only queues the error, and the queue is sent in the background. Exiting at once would lose the report of the crash, the error we most want to see. Waiting longer would keep a broken process alive. After 2s, or when the send fails, it exits anyway: a crashed process must never hang. Without `SENTRY_DSN` there is nothing to wait for, and it exits at once ([ADR 0021](decisions/0021-error-reporting.md)).
- **A failed start is a crash too,** for example when the port is taken (`EADDRINUSE`). Our `main.ts` calls `server.listen` on its own server: the error is then an `error` event that nobody handles, so the crash handlers log it and exit with 1.
- **Never `app.listen` next to your own server.** Express's shortcut creates a second server. That one answers the requests, but without our timeouts, and the shutdown does not know it. It also passes a listen error to its callback; if the callback ignores it, the service logs "listening" and exits with 0.
- **The container trap:** the main process in a container (PID 1) has no default reaction to `SIGTERM`. Without our handler, Node would ignore it, and every stop would wait for `SIGKILL`. The signal must also reach Node, so the Dockerfile starts Node directly and not through `npm start` ([ADR 0010](decisions/0010-container-images.md)).

## Shutdown words

| Word | Meaning | What goes wrong without it |
|---|---|---|
| **Graceful shutdown** | Finish the current work, then stop | A user saving a comment during a deploy gets an error |
| **In-flight request** | A request we received but have not answered yet | |
| **Drain** | Take no new requests, and let the in-flight ones finish. Like a shop that locks its door but still serves the customers inside | Those requests are cut off halfway |
| **Readiness (503)** | `/health/ready` says "send me no more traffic" | A load balancer keeps sending requests to a server that is closing |
| **Drain delay** | A short wait between the 503 and closing the door, because a load balancer checks only every few seconds | New requests are refused in that gap |
| **Deadline** (10s) | The longest we wait before we give up and exit with 1 | One stuck request blocks the stop until `SIGKILL`, with no log line saying why |
| **Grace period** (15s in `compose.yaml`) | How long Docker waits between `SIGTERM` and `SIGKILL` | It must be longer than our deadline, or Docker kills us first |
| **Closing resources** | Closing Redis and Prisma, then sending what error reporting and tracing still hold, **after** the requests finish | Closed too early, the last requests fail, and their errors and spans are lost |

The drain delay is 0 for now: the local nginx does not check readiness, so a delay would only slow down every Ctrl+C and restart. Kubernetes (M15) sets a real value, about 5s.

## A normal stop, in order

```
SIGTERM → readiness 503 → drain delay → no new connections
        → in-flight requests finish → close Redis, Prisma
        → send the last error reports (≤ 2s) and spans (≤ 2s) → exit 0

Not finished after 10s?   → log why → exit 1
Still running after 15s?  → Docker sends SIGKILL (137)
```

A second signal during this does not start a second shutdown. If a resource fails to close, or not every error report or span went out in time, the others are still closed, and the exit code is 1: the stop was not clean, and the log line `failed to close resource` says which one.

**Two traps in this sequence:**
- **Idle connections can hold up the drain.** `server.close()` closes the connections that are idle at that moment. One that is still busy becomes idle after its answer and then stays open for `keepAliveTimeout` (65s), so the shutdown would run into the deadline. nginx keeps such connections all the time. We therefore close idle connections every 100ms until none are left.
- **No `unref()` on the deadline timer.** It tells Node not to stay alive for the timer. With the server closed and a resource that hangs, Node would then leave quietly with 0, like a clean stop.

## Server timeouts

**Keep-alive** means reusing one connection for many requests, because opening a new one each time is slow.

| Timeout | The clock runs while... | Ours (Node's default) | What goes wrong without the right value |
|---|---|---|---|
| `keepAliveTimeout` | the connection is idle, **between** requests | 65s (5s) | A random `502`, see below |
| `headersTimeout` | the request's **headers** are arriving | 10s (60s) | **Slowloris:** an attacker opens thousands of connections and sends headers one byte at a time, until the server has no room for real users |
| `requestTimeout` | the **whole request** is arriving, headers and body | 30s (300s) | The same attack with a slow body (slow POST) |

- **The random `502`:** nginx keeps idle connections to the gateway for 60s, to reuse them. If Node closes one first, nginx can send a request into a connection that is just closing. It rarely shows up in local testing, only under real traffic. The rule for any reused connection: the server waits longer than the client, so the client always closes first. 65s is above 60s with a margin.
- **They are constants, not environment variables:** 65s only makes sense next to nginx's 60s. If one changes, the other must be checked.
- **`headersTimeout` may be below `keepAliveTimeout`.** Much advice online says it must be above, because old Node versions counted idle time too. Tested on Node 24: an idle connection stays open past `headersTimeout`, and the clock starts only with the next request.
- **`headersTimeout` must not be above `requestTimeout`.** Node checks this only for options given to `http.createServer()` (`ERR_OUT_OF_RANGE`). Set as properties on an existing server, a wrong order is accepted silently.
- **None of these limits how long our code takes to answer.** That is the job of the timeouts on calls to other services (`libs/resilience`).
