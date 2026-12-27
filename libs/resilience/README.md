# @blog/resilience

Protects calls to other services and outside APIs, so one slow or failing dependency cannot take its callers down with it.

## Usage

Create one object per dependency, once, at startup. All calls to that dependency go through it, because they share its circuit breaker.

```ts
const users = createProtectedDependency({
  name: 'users', // shown in the log lines
  logger,
  // Can this error pass by itself? Yes for a timeout or a 503, no for a 400.
  isRetryable: (error) => isTimeout(error) || isUnavailable(error),
  // Is the service unhealthy? A 404 is an answer, so it must not count. Without this option,
  // every error counts.
  isFailure: (error) => !isNotFound(error),
});

// `isTimeout`, `isUnavailable` and `isNotFound` are yours: only the caller knows what the errors of
// its client look like.

const names = await users.execute(
  (signal) => getAuthorNames(ids, signal),
  { idempotent: true, signal: userLeft },
);

// On shutdown:
users.shutdown();
```

- **Pass the `signal` on** to the real call, for example to `fetch`. It is the timeout: a call that ignores it can hang for as long as it likes.
- **`idempotent: true`** only when repeating the call does no harm. Without it there is one try and no retry.
- **`signal`** in the second argument is optional. It fires when nobody needs the answer any more.

## What `execute` throws

| Error | Meaning |
|---|---|
| `CircuitOpenError` | The service has been failing, so it was not even called |
| `TimeoutError` (a `DOMException`) | A try took too long, or the deadline for everything is over |
| the reason of your own `signal` | You cancelled the call |
| anything else | The error of the last try, unchanged |

These are not `AppError`s: the caller decides whether to answer with an error or with a fallback.

The defaults (3 tries, 1 s per try, 2.5 s for everything) and the reasons for them are in [ADR 0022](../../docs/decisions/0022-resilience.md). The patterns, a picture of one call through all three files, and the interview questions: [`docs/learning/resilience.md`](../../docs/learning/resilience.md).

## Tests

- `npx nx test resilience`: unit tests.
- `npx nx test-integration resilience`: against a real local HTTP server that hangs, fails and recovers. Needs no Docker.
