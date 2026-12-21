# 0016: Node runtime: timeouts, shutdown and crashes

Status: accepted

## Context
CLAUDE.md requires every service to shut down gracefully on `SIGTERM` and to exit on unhandled errors, using shared helpers from M4. The gateway had a basic shutdown of its own, Node's default server timeouts, and no crash handlers. What was open: the values, where the helpers live, and what a crash does. The background is in [node-runtime.md](../node-runtime.md).

## Decision
- **Three helpers, no new library.** `setServerTimeouts` and `createShutdown` in `libs/http`, because every service runs an HTTP server, at least for its probes. `registerCrashHandlers` in `libs/observability`, next to the logger and later Sentry.
- **Server timeouts are constants with no options:** `keepAliveTimeout` 65s (above nginx's 60s), `headersTimeout` 10s, `requestTimeout` 30s. No service has a reason for other values, and an option would let one bring back the random `502`s without any error.
- **Shutdown order:** readiness fails, drain delay, close the HTTP server and wait for running requests, close the resources one by one, exit 0. A resource that fails to close is logged, the others still close, and the exit code is 1.
- **One deadline of 10s covers all steps,** the drain delay included. It then logs and exits with 1. It stays below the 15s `stop_grace_period` in `compose.yaml`.
- **The drain delay is 0 for now.** Nothing in front of the gateway checks readiness locally. Kubernetes (M15) sets a real value.
- **A crash logs at `fatal` and exits with 1 at once,** with no graceful shutdown.
- **What ends the process or sends events is passed in** (`exitFn`, `events`), so tests can check exits and crashes without ending the test process.

## Consequences
- Every new service calls the three helpers in its `main.ts` and lists what it uses (Redis, Prisma) in `resources`.
- Changing nginx's keep-alive time means checking `keepAliveTimeout` too. No test connects the two.
- Requests running during a crash are lost. Clients see a failed request, and the orchestrator has to start a new process.
- gRPC, WebSockets and SQS consumers add their own closing step in their milestones (M6, M13, M10). Sentry's report is added to the crash handlers in M4 PR 10.

## Alternatives considered
- **A library such as `terminus` or `http-terminator`:** solves the same problem, but it is about a hundred lines here, and showing how it works is part of the project's purpose.
- **Graceful shutdown after a crash:** keeps running requests alive, but in a process whose state is unknown, so their answers could be wrong.
- **`headersTimeout` above `keepAliveTimeout`:** common advice, needed for old Node versions. Tested on Node 24, it is not needed, and it would weaken the protection against slow headers.
- **A fixed drain delay now:** would slow down every local restart for no benefit.
- **Timeouts as environment variables:** they depend on nginx's configuration, not on the environment.
