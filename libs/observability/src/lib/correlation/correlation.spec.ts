import { getCorrelationId, runWithCorrelationId } from './correlation.ts';

/** Waits `ms` milliseconds, then reads the correlation id: simulates a request awaiting a database call. */
const readAfter = (ms: number) =>
  new Promise<string | undefined>((resolve) =>
    setTimeout(() => resolve(getCorrelationId()), ms),
  );

describe('correlation id', () => {
  it('is set inside a run and absent outside', () => {
    // Outside a request (startup, shutdown) there is no id, and that must not throw.
    expect(runWithCorrelationId('abc', () => getCorrelationId())).toBe('abc');
    expect(getCorrelationId()).toBeUndefined();
  });

  it('survives an await', async () => {
    // The whole point of AsyncLocalStorage: after a request awaits something (a database call,
    // a gRPC call), its log lines must still carry its id.
    const id = await runWithCorrelationId('abc', async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return getCorrelationId();
    });

    expect(id).toBe('abc');
  });

  it('keeps concurrent requests apart', async () => {
    // Two requests interleave on one thread: 'a' starts first but finishes last. With a shared
    // variable instead of AsyncLocalStorage, 'a' would read 'b' (the last one written) and its
    // log lines would carry the wrong request's id.
    const ids = await Promise.all([
      runWithCorrelationId('a', () => readAfter(10)),
      runWithCorrelationId('b', () => readAfter(1)),
    ]);

    expect(ids).toEqual(['a', 'b']);
  });

  it('returns what the wrapped function returns', () => {
    // The middleware and handlers wrap their work in a run, so the result must pass through.
    expect(runWithCorrelationId('x', () => 42)).toBe(42);
  });
});
