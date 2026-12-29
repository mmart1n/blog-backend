# 0022: Timeouts, retries and circuit breakers

Status: accepted

## Context
From M6 on, opening one post is a chain of calls: gateway to blog, blog to users. If users gets slow, every request in blog waits for it, then every request in the gateway waits for blog, and the whole site hangs because of one service (a cascading failure). The project rule is that every outbound call has a timeout, a retry policy and a circuit breaker. Written by hand at every call, these would differ from place to place and be forgotten somewhere, so they belong in one library, built before the first gRPC call. How the patterns work is explained in [learning/resilience.md](../learning/resilience.md).

## Decision
- **One function, `createProtectedDependency` in `libs/resilience`,** protects all calls to one dependency. It is created once, at startup: the calls must share one breaker, and a breaker made per request starts empty and never opens.
- **The order, from the outside in:** deadline, retry, circuit breaker, timeout per try, the call. The breaker sees every single try, a call that hangs counts as a failure, and all tries together still end in time.
- **opossum is the circuit breaker, hidden behind our own function.** Callers see `execute`, `shutdown` and `CircuitOpenError`, never opossum. Replacing the library means changing one file.
- **The retry is our own code:** exponential backoff with full jitter, and it respects a wait the service asks for (`Retry-After`). If the service asks for more than `maxDelayMs`, the retry gives up at once instead of coming back too early.
- **Our own `AbortSignal` for every try, and opossum's `timeout` off.** opossum's timer stops only the waiting, not the call. Its `abortController` option does stop the call, but all calls share that one controller, so one slow call would cancel the healthy ones too.
- **Only calls marked `idempotent` are retried.** Without the mark there is one try. Forgetting it on a read costs a retry that might have helped; retrying a write by default could save a comment twice.
- **`isRetryable` is required.** No default is safe: "retry everything" repeats a 400, and "retry nothing" switches retries off without anyone noticing.
- **A user who leaves is not a failure of the service.** The breaker does not count it. Otherwise ten impatient users could open the breaker for everyone.
- **Defaults, each of them can be changed per dependency:**

| Setting | Default | Why |
|---|---|---|
| `attemptTimeoutMs` | 1 s | A slow but healthy call takes about 200 ms. After five times that, it is stuck |
| `deadlineMs` | 2.5 s | A user waits a few seconds at most, and the gateway still has to answer after it |
| `attempts` | 3 | Gets past a short hiccup. More only adds load to a struggling service |
| `baseDelayMs` | 100 ms | A short moment to recover, which a user doesn't notice |
| `maxDelayMs` | 1 s | In practice, the longest `Retry-After` we accept: one more try still fits before the deadline |
| `errorThresholdPercentage` | 50 | Opens when more than half of the calls fail. A few single errors do not open it |
| `volumeThreshold`, `windowMs` | 10 calls, 60 s | The demo has little traffic. With a 10 s window, a quiet hour would never reach 10 calls, and the breaker would never open |
| `resetTimeoutMs` | 30 s | Enough for a crashed service to restart, without showing errors for minutes after it is back |

## Consequences
- The first user is the gateway's calls to Cognito (M5), with settings of their own: no retries, and 5 s instead of 1 ([ADR 0026](0026-registration.md)). The gRPC calls follow in M6.
- The 200 ms behind the timeouts is an estimate, because there are no real calls to measure yet. Check the numbers against the traces in Jaeger once M6 runs.
- The timeout works only if the call uses the signal it is given. Code that ignores it can hang for as long as it likes, and the breaker does not notice.
- `CircuitOpenError` and `TimeoutError` are not `AppError`s, so a route that lets them through answers 500. The Cognito calls turn them into `503 AUTH_UNAVAILABLE`. M6 must do the same for gRPC, with its own error code, and decide whether each refused call is reported to Sentry: every 5xx is, and an open breaker during an outage could use up the monthly quota (ADR 0021).
- Retries belong to one layer only. If the gateway and blog both try 3 times, one click becomes up to 9 calls to users. M6 decides which layer retries.
- Every instance of a service has its own breaker and has to find out about an outage by itself. That is normal: a shared state in Redis would make every call depend on Redis.
- This does not protect against a user who sends the same write twice because our answer got lost. That needs an idempotency key, to be discussed with the first writes (M7, M9).

## Alternatives considered
- **cockatiel:** retry, breaker, timeout and bulkhead in one library, with a separate signal for each call and its own types. A good choice, and less code for us. We chose opossum because it does only the breaker, so we write the retry ourselves, which is worth more in a project made for learning.
- **opossum's own `timeout` and `abortController`:** less code, but one slow call cancels the healthy ones (checked by running opossum 10.0.0).
- **Our own breaker too:** about 60 lines for a simple one, but the time window and the single test call after the pause are easy to get wrong.
- **A bulkhead** (a limit on how many calls run at once): opossum has one (`capacity`), but choosing the limit needs traffic numbers that we don't have. The timeouts already limit how long calls pile up.
- **A service mesh** (Istio, Linkerd): does all of this outside the code, but adds a proxy next to every service. Too heavy here. It also doesn't know which calls are safe to repeat unless each route is configured.
