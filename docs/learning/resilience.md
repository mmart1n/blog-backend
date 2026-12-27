# Resilience: timeouts, retries and circuit breakers

Interview preparation: the problem first, then three patterns, each with a small version you can
write and run yourself, then how they fit together, then the library we use (opossum), then how
this project uses it. Linked words are explained in the [glossary](glossary.md).

> The opossum facts were checked by running opossum 10.0.0 on Node 24 (December 2026).

## 1. The problem: one slow service takes the others down

From M6 on, opening one post is a chain of calls:

```
browser → gateway → blog service → users service (author names)
```

Now the users service gets slow. Not down, just slow: a bad query, a full disk, a deploy that
went wrong. Every call to it takes 30 seconds instead of 30 ms. Follow what happens:

1. The blog service calls users for every post. Each call now waits 30 s. Meanwhile the blog
   service keeps each request open: its memory, its database connection from the pool, its slot
   in the event loop's work.
2. Requests keep arriving at the usual rate, say 50 a second. After 30 s, 1,500 requests are
   waiting inside the blog service. Its database pool (say 10 connections) is long used up, so
   even requests that don't need users now wait for a connection.
3. The gateway calls blog for every page. Its calls now wait too, and pile up the same way.
4. Users see every page hang, not only the author names. One slow service has taken down the
   whole site.

This is a **cascading failure**: a failure that spreads from one service to everything that calls
it, and from there to everything that calls those. Waiting is what spreads it. A service that
waits forever for a slow neighbour becomes slow itself.

The cure is a rule for every call to another service (or database, or outside API): **decide in
advance how long you will wait, how often you will try, and when you will stop trying.** Three
patterns do that:

| Pattern | Question it answers | Without it |
|---|---|---|
| **Timeout** | How long do I wait for one answer? | One slow call holds the request forever |
| **Retry with backoff and jitter** | Should I try again, and when? | A passing hiccup (a dropped connection) becomes an error for the user |
| **Circuit breaker** | Should I even try, or has this service been failing? | Every request keeps waiting for a service that is known to be down |

They are not alternatives. A real call uses all three, in a specific order (section 5).

## 2. Timeout

### The idea

Every call gets a time limit. When it runs out, you stop waiting and treat the call as failed.
The waiting request is freed at once and can answer the user (with an error, or with a fallback,
section 5).

How long? Long enough for a normal answer on a bad day, much shorter than a user's patience. A
common way: look at how long the call takes for the slowest 1% of requests (the 99th
[percentile](glossary.md#percentile), "p99") and set the timeout a little above it. If users
usually get the author names in 30 ms, and the slowest 1% in 200 ms, a timeout of 500 ms to 1 s
is reasonable. 30 s is not.

### Stopping the wait is not stopping the work

This is the trap. When your timeout fires, the other side doesn't know: it keeps working on a
request nobody waits for any more. A plain `Promise.race` with a timer only stops *you* from
waiting. To also stop the work, the call must be cancellable:

- **HTTP with `fetch`:** pass an `AbortSignal`. When it fires, `fetch` closes the connection, and
  the server can notice that the client left.
- **gRPC:** every call has a **deadline** (an absolute end time). It travels to the server with the
  request. When it passes, gRPC cancels the call on the server too, but our server code must notice
  that and stop its own work. The server can also pass the remaining time on to the services it
  calls itself (**deadline propagation**). Go and Java do that by default. In Node
  (`@grpc/grpc-js`) you ask for it, by giving the outgoing call the incoming one as its `parent`.
- **A database query:** the driver's own statement timeout.

### A minimal version

`AbortSignal.timeout(ms)` (built into Node and browsers) gives a signal that fires after `ms`
milliseconds. `fetch` stops when it fires:

```ts
// timeout.ts: run with `node timeout.ts`
async function getWithTimeout(url: string, timeoutMs: number): Promise<unknown> {
  // The signal fires after `timeoutMs`. fetch then rejects with a `TimeoutError`
  // and closes the connection, so the work on our side stops too.
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  return response.json();
}

try {
  // httpbin's /delay/3 answers after 3 s, so a 1 s timeout always fires.
  await getWithTimeout('https://httpbin.org/delay/3', 1_000);
} catch (error) {
  console.log((error as Error).name); // "TimeoutError"
}
```

For work that takes no signal, a generic version can only stop the waiting:

```ts
function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs);
  });
  // Whichever settles first wins. `finally` clears the timer, or it would keep
  // the process alive for `timeoutMs` after a fast answer.
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}
```

## 3. Retry with backoff and jitter

### The idea

Some failures pass by themselves within a second: a connection was dropped, one instance of the
other service was just stopping, a load balancer moved a connection. Trying again a moment later often works, and the
user never notices.

But retries are dangerous in three ways, and each has its rule:

1. **Only retry what is safe to repeat.** A read (`GET`) is. "Create a comment" may not be: if the
   first attempt did reach the server and only the answer got lost, a retry creates a second
   comment. Retry a write only if it is [idempotent](glossary.md#idempotent) (repeating it changes
   nothing), for example with an idempotency key the server uses to recognize the repeat.
2. **Only retry failures that can pass.** A timeout, a dropped connection, `503 Service
   Unavailable`, gRPC `UNAVAILABLE`: yes. `400 Bad Request`, `401`, `404`: never; the same request
   will fail the same way, and you only add load. `429 Too Many Requests`: only after its
   `Retry-After`.
3. **Wait longer each time, and not all at the same moment.** This is backoff and jitter, below.

### Backoff: wait longer each time

If a service is overloaded, retrying at once adds load exactly when it can least take it. So the
wait grows with each attempt, usually doubling: 100 ms, 200 ms, 400 ms, 800 ms. This is
**exponential backoff**. It has a cap (say 2 s), and the number of attempts has a limit (say 3).

### Jitter: not all at the same moment

Backoff alone still has a problem. Say the users service restarts, and 1,000 calls fail at the
same instant. With plain backoff, all 1,000 retry exactly 100 ms later, all at once, and again at
200 ms, all at once. Each wave can knock the service over again as it comes back. This is the
[thundering herd](glossary.md#thundering-herd).

**[Jitter](glossary.md#jitter)** spreads them out: each client waits a *random* time up to the
backoff value. "Full jitter" picks anything between 0 and the backoff:

```
wait before the 2nd try: random between 0 and 100 ms
wait before the 3rd try: random between 0 and 200 ms
wait before the 4th try: random between 0 and 400 ms
```

The 1,000 retries now arrive spread over the whole window instead of in one spike.

### A minimal version

```ts
// retry.ts: run with `node retry.ts`
interface RetryOptions {
  attempts: number; // how many tries in total, the first one included
  baseDelayMs: number; // the backoff before the second try
  maxDelayMs: number; // the cap on any one wait
  isRetryable: (error: unknown) => boolean; // which failures can pass by themselves
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function retry<T>(work: () => Promise<T>, options: RetryOptions): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      // Out of attempts, or a failure that will not pass (a 400): give up at once.
      if (attempt >= options.attempts || !options.isRetryable(error)) {
        throw error;
      }
      // Exponential backoff with a cap: 100, 200, 400, ... at most maxDelayMs.
      const backoff = Math.min(options.maxDelayMs, options.baseDelayMs * 2 ** (attempt - 1));
      // Full jitter: a random wait between 0 and the backoff.
      await sleep(Math.random() * backoff);
    }
  }
}

// A fake call that fails twice, then works.
let calls = 0;
const flaky = async () => {
  calls++;
  if (calls < 3) {
    throw new Error('ECONNRESET');
  }
  return 'ok';
};

const result = await retry(flaky, {
  attempts: 3,
  baseDelayMs: 100,
  maxDelayMs: 2_000,
  isRetryable: (error) => (error as Error).message === 'ECONNRESET',
});
console.log(result, 'after', calls, 'calls'); // ok after 3 calls
```

### Retries multiply

Retries at every layer multiply. If the gateway tries 3 times, and each of those reaches the blog
service, which tries users 3 times, users gets up to 9 calls for one click. With one more layer,
27. During an outage, that turns a struggling service into a flattened one (a **retry storm**).
The usual rules: retry at one layer only, preferably the one closest to the failing call; keep
the attempt count small (2 or 3); and stop retrying when the circuit breaker says the service is
down (next section).

## 4. Circuit breaker

### The idea

Timeouts and retries still *try* every call. If the users service has been failing for a minute,
every request still waits the full timeout, maybe three times, before it gives up. That is
wasted time for the user, and wasted load on a service that is trying to recover.

A circuit breaker remembers recent results. When too many calls fail, it stops calling the
service for a while and fails at once instead ("fail fast"). After a pause it lets one test call
through: if that works, normal calls resume.

The name comes from the electrical breaker in a house: when too much current flows, it opens the
circuit, so one broken device doesn't burn down the wiring. Someone closes it again when it is
safe.

### Three states

```
           too many failures
  CLOSED ───────────────────────► OPEN
    ▲                              │
    │ test call works              │ after resetTimeout
    │                              ▼
    └────────────────────────── HALF-OPEN
           test call fails: back to OPEN
```

- **Closed** (normal): calls go through. The breaker counts successes and failures over a recent
  window, for example the last 10 seconds.
- **Open** (tripped): calls are refused at once, without being made. The caller gets an error
  right away (or a fallback), instead of waiting for a timeout.
- **Half-open** (testing): after a pause (`resetTimeout`, say 30 s), the next call is let through
  as a test. Success closes the breaker; failure opens it again for another pause.

"Closed" meaning "working" feels backwards at first. Think of the electrical circuit: closed means
current flows.

### When does it trip?

Two numbers, and both matter:

- **An error rate:** for example, more than 50% of calls in the window failed.
- **A minimum number of calls:** for example, at least 10 calls in the window. Without it, the
  very first failure (1 of 1, 100%) opens the breaker, at a quiet hour or right after a start.

### A minimal version

A class, because it holds state between calls (the repo's rule: classes where something holds
state).

```ts
// breaker.ts: run with `node breaker.ts`
type State = 'closed' | 'open' | 'half-open';

interface BreakerOptions {
  windowSize: number; // how many recent calls to judge by
  minimumCalls: number; // no decision before this many calls
  failureRate: number; // 0.5 = open when half of them failed
  resetTimeoutMs: number; // how long to stay open before a test call
}

class SimpleCircuitBreaker {
  private state: State = 'closed';
  private results: boolean[] = []; // the most recent calls: true = success
  private openedAt = 0;
  private readonly options: BreakerOptions;

  constructor(options: BreakerOptions) {
    this.options = options;
  }

  async call<T>(work: () => Promise<T>): Promise<T> {
    if (this.state === 'open') {
      // Still in the pause: refuse at once, without calling.
      if (Date.now() - this.openedAt < this.options.resetTimeoutMs) {
        throw new Error('circuit open');
      }
      // The pause is over: let this one call through as a test.
      this.state = 'half-open';
    }

    try {
      const result = await work();
      this.record(true);
      return result;
    } catch (error) {
      this.record(false);
      throw error;
    }
  }

  private record(success: boolean): void {
    if (this.state === 'half-open') {
      // The test call decides alone.
      if (success) {
        this.state = 'closed';
        this.results = [];
      } else {
        this.trip();
      }
      return;
    }

    this.results.push(success);
    if (this.results.length > this.options.windowSize) {
      this.results.shift();
    }
    const failures = this.results.filter((ok) => !ok).length;
    if (
      this.results.length >= this.options.minimumCalls &&
      failures / this.results.length >= this.options.failureRate
    ) {
      this.trip();
    }
  }

  private trip(): void {
    this.state = 'open';
    this.openedAt = Date.now();
  }

  get currentState(): State {
    return this.state;
  }
}

// Try it: a service that is down for the first 12 calls, then healthy.
const breaker = new SimpleCircuitBreaker({
  windowSize: 10,
  minimumCalls: 5,
  failureRate: 0.5,
  resetTimeoutMs: 1_000,
});
let n = 0;
const service = async () => {
  n++;
  if (n <= 12) {
    throw new Error('down');
  }
  return 'ok';
};

for (let i = 0; i < 8; i++) {
  await breaker.call(service).catch((error: Error) => {
    console.log(`call ${i + 1}: ${error.message}, breaker ${breaker.currentState}`);
  });
}
// Calls 1 to 5 fail ("down"); after the 5th the breaker opens, and calls 6 to 8 are
// refused at once ("circuit open") without reaching the service.

console.log('the service was called', n, 'times'); // 5: refused calls never reach it

await new Promise((resolve) => setTimeout(resolve, 1_100));
// The pause is over: the next call is the half-open test. The service still fails (n is 6),
// so the breaker opens again for another second.
await breaker.call(service).catch(() => {});
console.log('after the test call:', breaker.currentState); // open
```

**Why the constructor is written the long way.** Both of these declare a field and assign it:

```ts
// Short form (a "parameter property"), common in Angular. Node refuses to run it.
class ShortForm {
  constructor(private readonly options: BreakerOptions) {}
}

// Long form, used here.
class LongForm {
  private readonly options: BreakerOptions; // declare the field

  constructor(options: BreakerOptions) {
    this.options = options; // assign it
  }
}
```

In the short form the assignment is not written anywhere: the TypeScript compiler generates it. Node
doesn't compile TypeScript, it only erases the types and runs what is left:

```js
// What would be left of the short form: `options` is never saved.
class ShortForm {
  constructor(options) {}
}

// What is left of the long form: correct JavaScript.
class LongForm {
  options;

  constructor(options) {
    this.options = options;
  }
}
```

So Node refuses to run a file with the short form. The repo's `erasableSyntaxOnly` setting makes TypeScript report the short form as an
error, so you see it in the editor. It forbids `enum` for the same reason.

**What this version leaves out, and a library adds:** a window by time instead of by count, only one
test call at a time in half-open, events you can log, statistics, and a fallback.

## 5. How they fit together

### The order

A call wrapped in all three looks like this, from the outside in:

```
retry( breaker( timeout( the call ) ) )
```

- **The timeout is innermost.** It limits one attempt. A hanging call then counts as a failure,
  so the breaker can see it. Without a timeout, a breaker never notices a service that hangs:
  the call never fails, it just never ends.
- **The breaker wraps each attempt.** Every attempt, retries included, counts towards its error
  rate.
- **The retry is outermost,** and it must not retry a "circuit open" error: that failure does not
  pass in 100 ms, and retrying it is exactly the pressure the breaker exists to stop.
- **An overall deadline over all of it,** so retries can't add up to more than the request can
  wait: 3 attempts of 1 s each, plus the waits between them, is more than 3 s, which may be longer
  than the gateway waits for blog.

Resilience4j, the common Java library, uses the same order by default (retry outside, breaker,
then time limiter inside).

### Fallback: what to answer when the call fails

When the call fails (timeout, error, open breaker), you can often still give a useful answer:

- **A default:** the blog service can't reach users for author names. Instead of failing the
  whole post, show the post with "Unknown author". The page works, minus one detail. This is
  **graceful degradation**.
- **A cached value:** the last known answer, marked as possibly old.
- **An error, but a fast and clear one:** `503` with a code that says "try again later", instead
  of a 30 s hang.

A fallback must be cheap and must not call the same failing service.

### Bulkhead: limit how many calls wait at once

A ship is split into sealed compartments (bulkheads), so a leak floods one, not the whole hull.
The software version limits how many calls to one service may be in flight at the same time, say
20. The 21st is refused at once. Then a slow service can tie up at most 20 requests, and
everything else keeps working. opossum has this built in (`capacity`), with a catch: see its
[pitfalls](#pitfalls).

### What the user sees

| Situation | Without these patterns | With them |
|---|---|---|
| One connection to users drops | That page fails | A retry hides it |
| users restarts for 2 s | Every page that needs it fails | Our retries are over in well under a second, so they don't cover 2 s; the fallback does ("Unknown author") |
| users is slow (30 s) | Every page hangs 30 s; the site goes down | Calls time out after 1 s; after a few seconds the breaker opens; posts show "Unknown author" at once |
| users comes back | Hit by every waiting request and their retries at once | One test call, then normal traffic |

## 6. opossum

### What it is

opossum is a widely used circuit breaker for Node.js (about 1.7 million downloads a week). It lives
in the `nodeshift` organization on GitHub, and several of its maintainers work at Red Hat. Named
after the animal that plays dead when in danger: the breaker "plays dead" (open) until it is safe.
It has no runtime dependencies. It is written in JavaScript, so the types come from a separate
package, `@types/opossum`, which can lag behind (8.1.9 while opossum is at 10.0.0).

It is a circuit breaker with a timeout and a bulkhead built in. It does **not** retry; we write
the retry ourselves (section 3), or use a small helper library.

### The basic use

```ts
import CircuitBreaker from 'opossum';

// The function to protect: any function that returns a promise.
async function getAuthorNames(ids: string[]): Promise<Map<string, string>> {
  // The time limit is ours, one new signal per call: when it fires, this call is cancelled and
  // rejects, and opossum counts a failure.
  const response = await fetch(`http://users/names?ids=${ids.join(',')}`, {
    signal: AbortSignal.timeout(1_000),
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`); // fetch does not reject on a 500 by itself
  }
  return new Map(Object.entries(await response.json()));
}

const breaker = new CircuitBreaker(getAuthorNames, {
  timeout: false, // opossum's own timer is off: the signal above does the job, see Pitfalls
  errorThresholdPercentage: 50, // open when MORE than half the calls in the window failed
  volumeThreshold: 10, // ... and only once the window has at least 10 calls
  resetTimeout: 30_000, // stay open for 30 s, then let one test call through
  rollingCountTimeout: 10_000, // the window: the last 10 s ...
  rollingCountBuckets: 10, // ... counted in 10 buckets of 1 s each
});

// Instead of calling the function, fire the breaker with the same arguments.
const names = await breaker.fire(['id-1', 'id-2']);
```

### Options worth knowing

| Option | Default | What it does | Note |
|---|---|---|---|
| `timeout` | 10 s | A call slower than this is a failure | `false` turns it off. It only stops the waiting, not the work |
| `errorThresholdPercentage` | 50 | The error rate that opens the breaker | It must be **above** this number: 5 failures of 10 don't open it, 6 of 11 do |
| `volumeThreshold` | 0 | Calls needed in the window before it can open | With 0, the first failure after a start opens it. Set it |
| `resetTimeout` | 30 s | How long it stays open before half-open | |
| `rollingCountTimeout`, `rollingCountBuckets` | 10 s, 10 | The window and how finely it is counted | Statistics older than the window are dropped bucket by bucket |
| `capacity` | no limit | The bulkhead: how many calls may run at once | Over it, a call is refused |
| `errorFilter` | counts every error | A function: return `true` for an error that must **not** count as a failure | For example a 404: the service answered, so it is healthy. opossum then counts a *success*. The caller still gets the error, and the fallback does not run |
| `abortController` | none | opossum aborts it when a call times out | One controller for the whole breaker. Don't use it, see [Pitfalls](#pitfalls) |
| `name`, `group` | the function's name | Labels for logs and statistics | |

The errors opossum creates itself have a `code`, so our code can tell them apart from errors of the
called service: `EOPENBREAKER` (refused, the breaker is open), `ETIMEDOUT` (its own timeout),
`ESEMLOCKED` (refused by the bulkhead), `ESHUTDOWN` (called after `shutdown()`).

### The rolling window and its buckets

The breaker judges only recent calls: a failure from an hour ago says nothing about now.
`rollingCountTimeout: 10_000` means "look at the last 10 seconds" (the window), and
`rollingCountBuckets: 10` splits them into 10 buckets of 1 second each. opossum doesn't remember
every call. It keeps one small set of counters per bucket, and a call adds 1 to the current one.

An example: 5 calls per second, and in seconds 1 and 2 the users service fails 2 of every 5. At the
end of second 10:

| Second | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | Whole window |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Calls | 5 | 5 | 5 | 5 | 5 | 5 | 5 | 5 | 5 | 5 | **50** |
| Failures | 2 | 2 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | **4** |

The error rate is 4 / 50 = 8%. One second later, the oldest bucket (second 1) is thrown away with
everything in it, and a new one (second 11) is added:

| Second | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | Whole window |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Calls | 5 | 5 | 5 | 5 | 5 | 5 | 5 | 5 | 5 | 5 | **50** |
| Failures | 2 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | **2** |

Now it is 2 / 50 = 4%. The window moves forward with time, so it is called a **rolling window**.
With only 1 bucket, all counts would disappear at once every 10 seconds. In practice you choose the
window and leave the buckets at 10.

### Choosing the window and `volumeThreshold` together

A long window reacts slowly, because many old successes hide new failures. A short one reacts fast,
but may never hold enough calls to reach `volumeThreshold`, and then **the breaker never opens**.

An example: 3 calls per second, `volumeThreshold: 10`, and the service is completely down:

| Window | Calls in the window | At least 10? | Error rate | Breaker |
|---|---|---|---|---|
| 10 s | grows up to 3 × 10 = 30 | Yes, during the 4th second | 100% | Opens |
| 2 s | stays around 3 × 2 = 6 | **No, never** | 100% | **Stays closed** |

With the 2 s window, old calls are dropped as fast as new ones come in, so the count stays around 6
however long the outage lasts. Every request keeps waiting for its timeout, as if there were no
breaker, and nothing warns you about it. The rule:

```
calls per second × window in seconds   must be clearly above   volumeThreshold
```

**Use the traffic of a quiet hour for this, not the peak.** If there are too few calls, make the
window longer or the threshold lower. Not too low, though: with a threshold of 4, 3 unlucky failures
are enough to open the breaker.

### Events

The breaker is an `EventEmitter`: you listen with `breaker.on('open', () => ...)`.

| Event | When it fires | What to do with it |
|---|---|---|
| `open` | The breaker opened: calls are now refused | Log at `warn` |
| `halfOpen` | The pause is over: the next call is the test | Log at `info` |
| `close` | The test call worked: back to normal | Log at `info` |
| `success` | A call worked, or `errorFilter` returned `true` for its error | Count |
| `failure` | A call failed | Count |
| `timeout` | opossum's own `timeout` ran out (`failure` fires too) | Count |
| `semaphoreLocked` | The bulkhead refused a call (`failure` fires too) | Count |
| `reject` | A call was refused because the breaker is open (`failure` does not fire) | Count |
| `fallback` | The fallback ran | Count |

The first three are state changes: rare and important, so log them. The others fire on every call,
so logging them would flood the log. You don't have to count them yourself: `breaker.stats` holds
the counts of the current window, ready for metrics.

### Fallback

```ts
breaker.fallback(() => new Map()); // no names: the post shows "Unknown author"
```

The fallback runs when the call fails, times out, or is refused (open breaker or bulkhead). Its
result is what `fire` resolves with. It receives the arguments of the call, then the error.

**One consequence for retries:** with a fallback on the breaker, `fire` resolves even when the call
failed, so a retry around it sees a success and never tries again. When you use both, put the
fallback outside the retry instead of on the breaker.

```ts
// `retry` is the function from section 3.

// Wrong: the first call fails, the fallback turns that into an empty Map, and `retry` thinks it
// worked. The service is called once, and the user sees "Unknown author" after a single hiccup.
breaker.fallback(() => new Map());
const names = await retry(() => breaker.fire(ids), retryOptions);

// Right: no fallback on the breaker. A failed call rejects, so `retry` tries again. Only when
// it gives up does the `catch` supply the empty Map.
const names = await retry(() => breaker.fire(ids), retryOptions).catch(() => new Map());
```

### Pitfalls

- **One breaker per dependency, created once.** A breaker made inside a request handler starts
  empty every time and never opens. Make it at startup, next to the client it protects.
- **Not one breaker for unrelated calls.** If `GetAuthorNames` fails, `GetProfile` on the same
  service may still work, or may not. One breaker per service is the usual start; per method when
  their health differs.
- **The client's mistakes are not the service's failures.** A `404` or `INVALID_ARGUMENT` means
  the service works. Without `errorFilter`, a burst of bad requests opens the breaker for
  everyone.
- **A timeout that doesn't cancel.** With only opossum's `timeout`, a timed-out call keeps running
  in the background, holding a connection, and its late result is thrown away. Use a signal per
  call inside the function (`AbortSignal.timeout`, as in the example above) or a gRPC deadline.
- **`abortController` is shared by all calls of the breaker.** One slow call cancels the healthy
  ones too. See [the next part](#cancelling-a-slow-call-one-signal-per-call).
- **Bulkhead refusals count as failures.** A call refused by `capacity` raises the error rate, so a
  burst of traffic to a healthy service can open the breaker. An `errorFilter` that returns `true`
  for `ESEMLOCKED` prevents it, but then the fallback doesn't run for those calls.
- **Tests and the real clock.** `resetTimeout` and the rolling window use timers; tests use fake
  timers (`vi.useFakeTimers()`) or tiny values.
- **Shut it down.** A breaker holds timers for its window. They don't keep the process alive (they
  are `unref`'d), but they keep running as long as the process does, so tests that create many
  breakers should call `breaker.shutdown()`. It also removes all event listeners, and every later
  `fire` is refused with `ESHUTDOWN`.

### Cancelling a slow call: one signal per call

An `AbortController` is a stop button that works **once**. You hand its `signal` to a call such as
`fetch`, and `controller.abort()` cancels every call that holds this signal. It can't be un-pressed.
If you know RxJS: it is like `takeUntil(this.stop$)`, where one `stop$` ends every stream using it.

opossum's `abortController` option takes one controller for the whole breaker, so all calls share
one stop button:

```ts
// Wrong: ONE button, created once.
const controller = new AbortController();
const breaker = new CircuitBreaker(
  (id: string) => fetch(`http://users/${id}`, { signal: controller.signal }),
  { timeout: 1_000, abortController: controller },
);
```

| Time | What happens |
|---|---|
| 0 ms | Call A starts. The service is slow to answer it |
| 900 ms | Call B starts. It is healthy and would finish at 1,100 ms |
| 1,000 ms | A reaches its timeout, and opossum presses the button to cancel it. **B is cancelled too** |
| 1,500 ms | Call C starts. The button is already pressed, so **C fails at once**, like every call after it |

**`autoRenewAbortController: true` doesn't save B or C.** It never presses the button (opossum's
`timeout` does that). It only puts in a new one, and only when the breaker goes half-open or closes:

- **B** was already running and holds the old signal. Even a new button that came immediately would
  not help it.
- **C** starts later, so a new button would help it. But after one timeout the breaker is usually
  still closed. Its state didn't change, so no new button comes, and C gets the pressed one.

The example above would not even use a new button, because the function always reads the signal of
the original `controller`. It would have to ask the breaker on each call:

```ts
// Still wrong for B and C, but at least it sees a new button once there is one.
const breaker = new CircuitBreaker(
  (id: string) => fetch(`http://users/${id}`, { signal: breaker.getSignal() }),
  { timeout: 1_000, autoRenewAbortController: true }, // opossum creates the controller itself
);
```

The fix is a new signal for every call, created inside the function. It replaces `timeout`,
`abortController` and `autoRenewAbortController` together:

```ts
// Right: `AbortSignal.timeout` runs on each call, so A, B and C each get their own signal.
const breaker = new CircuitBreaker(
  (id: string) => fetch(`http://users/${id}`, { signal: AbortSignal.timeout(1_000) }),
  { timeout: false }, // opossum's own timer is off, the signal does the job
);
```

When the signal fires, `fetch` rejects and the breaker counts a failure, so slow calls still open
it. Three things to know:

- **The error is a `TimeoutError`,** not opossum's `ETIMEDOUT`. The retry must treat it as "may try
  again".
- **opossum's `timeout` event doesn't fire,** and `breaker.stats.timeouts` stays 0. Timeouts are
  counted under `failure`; to count them separately, check the error's name.
- **The function must really use the signal.** opossum's timer is off, so if you forget to pass the
  signal, a hanging call waits far too long and the breaker doesn't notice it in the meantime.

For gRPC the idea is the same, with a deadline per call instead of a signal.

## 7. Compared with the alternatives

| Option | What it is | Compared with opossum |
|---|---|---|
| Our own small breaker (section 4) | 60 lines | Fine for learning; a library has the edge cases fixed (time windows, one test call, events) |
| `cockatiel` | A Node library with retry, breaker, timeout, bulkhead and fallback as composable policies, in the style of .NET's Polly, written in TypeScript | One library for all patterns, with a new abort signal for each call. Downloaded more than opossum (about 2.7 million a week against 1.7) |
| `p-retry`, `async-retry` | Small retry helpers | Retry only; often paired with opossum |
| A service mesh (Istio, Linkerd) | A proxy next to every service that does timeouts, retries and breaking outside your code | No code in the service, set per route in config. Mostly used on Kubernetes, much more to run. Worth knowing at M15 |
| Resilience4j (Java), Polly (.NET) | The same patterns in other languages | The names and the order of patterns are the same everywhere |

## 8. How this project uses it

All of it is in `libs/resilience`, in three files. The reasons for each choice are in
[ADR 0022](../decisions/0022-resilience.md).

| File | Its job | What it doesn't know |
|---|---|---|
| `retry.ts` | Try again, and wait in between | What a breaker or a timeout is |
| `circuit-breaker.ts` | Count failures, and refuse calls while the service is down (opossum) | That there are retries |
| `protected-dependency.ts` | Put the two together, and add the time limits | What is being called: HTTP, gRPC, ... |

A service uses only the third one. It creates one object per dependency, once, at startup, and sends
every call through it:

```ts
const users = createProtectedDependency({ name: 'users', logger, isRetryable });

const names = await users.execute(
  (signal) => getAuthorNames(ids, signal), // the call itself. It must use the signal
  { idempotent: true }, // safe to repeat, so it may be retried
);
```

### One call through all three files

```
users.execute(work, { idempotent: true })
  │
  ▼
protected-dependency.ts   starts the deadline: 2.5 s for everything together
  │
  ▼
retry.ts                  starts a try ◄─────────────────────────────┐
  │                                                                  │
  ▼                                                                  │
protected-dependency.ts   oneAttempt(): a new 1 s timeout,           │
  │                       for this try only                          │
  ▼                                                                  │
circuit-breaker.ts        open?   → CircuitOpenError, no call made   │
  │                       closed? → go on                            │
  ▼                                                                  │
work(signal)              the real call, for example fetch           │
  │                                                                  │
  ├─ it worked → the breaker counts a success, you get the result    │
  │                                                                  │
  └─ it failed → the breaker counts a failure                        │
       │                                                             │
       ▼                                                             │
     retry.ts             may it try again?                          │
       ├─ yes → log it, wait a random moment ────────────────────────┘
       └─ no  → you get the error
```

`protected-dependency.ts` appears twice, and this is the part that is hard to see in the code: it
calls `retry`, and gives it the function `oneAttempt` as an argument. `retry` then calls that function
once per try. So everything written inside `oneAttempt` is new on each try, and everything outside it
exists once per call.

The answer to "may it try again?" is no when:

- the call was not marked `idempotent`, or this was the 3rd try,
- `isRetryable` says that the error will not pass by itself (a 400),
- the breaker refused the call, because it will still refuse it 100 ms later,
- the service asked for a longer wait than 1 s,
- the user left, or the 2.5 s are over.

### The same call with times

The first try hangs, the second one works:

| Time | What happens | File |
|---|---|---|
| 0 ms | The deadline starts, then try 1 with its own 1 s timeout | `protected-dependency.ts` |
| 1,000 ms | The timeout of try 1 fires and cancels the call. One failure is counted | `circuit-breaker.ts` |
| 1,000 ms | A timeout can pass, so it waits a random time up to 100 ms, say 50 ms | `retry.ts` |
| 1,050 ms | Try 2 starts, with a new 1 s timeout | `protected-dependency.ts` |
| 1,080 ms | The answer is here. One success is counted, and the caller gets the result | `circuit-breaker.ts` |

If the service hangs on every try, the third one starts after a bit more than 2 s and doesn't get its
full second: the deadline ends everything at 2.5 s.

The breaker counts **tries**, not calls. When users is down, one call with 3 tries is 3 failures, so
the 10 failures that open it are reached during the 4th call.

### What it doesn't do yet

- **Nothing uses it yet.** The first calls are the gRPC calls in M6 (gateway to blog and users, blog
  to users).
- **Its errors are not API errors yet.** M6 turns an open breaker or a timeout into a `503` with its
  own code, or into a fallback such as "Unknown author".
- **No bulkhead.** Choosing the limit needs real traffic numbers.

## 9. Interview questions

**What is a cascading failure, and how do you prevent it?**
A failure that spreads: a slow service makes its callers wait, they run out of connections or
memory, and become slow for their own callers. You prevent it by bounding every wait: a timeout
on every outbound call, few retries with backoff and jitter, a circuit breaker so a known-bad
service is not called at all, a bulkhead so one dependency can only tie up part of the
capacity, and a fallback so users get a degraded answer instead of an error.

**Explain the three states of a circuit breaker.**
Closed: calls go through, and failures are counted over a recent window. Open: after the error
rate passes a threshold (with a minimum number of calls), calls are refused at once without being
made. Half-open: after a pause, one test call goes through; success closes the breaker, failure
opens it again.

**Why do retries need backoff and jitter?**
Backoff gives an overloaded service time to recover instead of hitting it again at once. Jitter
spreads the retries of many clients over time; without it, every client that failed at the same
moment retries at the same moment, and those synchronized waves can keep the service down.

**Which calls may be retried?**
Calls that are safe to repeat (reads, or writes made idempotent with an idempotency key), and
only for failures that can pass by themselves: timeouts, dropped connections, 503, gRPC
`UNAVAILABLE`. Never a 400, 401 or 404: the same request fails the same way.

**In what order do you combine timeout, retry and circuit breaker?**
Timeout innermost, so a hanging call counts as a failure. The breaker around each attempt. Retry
outermost, without retrying "circuit open". And an overall deadline, so all attempts together
still fit inside what the caller can wait.

**Does a timeout stop the work on the other side?**
Not by itself; it only stops you waiting. To stop the work, the call must be cancelled: an
`AbortSignal` for `fetch`, a deadline for gRPC (which also travels to the server), a statement
timeout for a database query.

**Why does a circuit breaker need a minimum number of calls?**
Without it, the first failure after a start or at a quiet hour is a 100% error rate, and the
breaker opens on a single unlucky call.
