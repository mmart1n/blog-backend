import { captureLogger } from '@blog/observability/testing';
import {
  createCircuitBreaker,
  CircuitOpenError,
  type CircuitBreaker,
  type CircuitBreakerOptions,
} from './circuit-breaker.ts';

const down = new Error('down');
const work = async () => 'ok';

describe('createCircuitBreaker', () => {
  const log = captureLogger();

  beforeEach(() => {
    // The breaker's window and pause run on timers. With fake ones, a test jumps 30 s ahead instead
    // of waiting, and a slow CI machine cannot change the result.
    vi.useFakeTimers();
    log.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const createBreaker = (overrides: Partial<CircuitBreakerOptions> = {}) =>
    createCircuitBreaker({
      name: 'users',
      logger: log.logger,
      // Opens after 3 failures, so the tests stay short. The other settings keep their defaults, so
      // the tests check those too: a 60 s window, a 30 s pause, more than 50% failures.
      volumeThreshold: 3,
      ...overrides,
    });

  const failTimes = async (
    breaker: CircuitBreaker,
    times: number,
    error = down,
  ) => {
    for (let i = 0; i < times; i++) {
      // `toBe`: the very same error comes back, not a wrapped one. The caller must see what really
      // went wrong.
      await expect(breaker.execute(() => Promise.reject(error))).rejects.toBe(
        error,
      );
    }
  };

  it('returns the result of the work', async () => {
    const user = { name: 'Martin' };

    await expect(createBreaker().execute(async () => user)).resolves.toBe(user);
  });

  it('refuses every call without running it once too many have failed', async () => {
    // Another function than the failing ones: all calls to one dependency share one breaker.
    const refusedWork = vi.fn();
    const breaker = createBreaker();

    await failTimes(breaker, 3);

    await expect(breaker.execute(refusedWork)).rejects.toBeInstanceOf(
      CircuitOpenError,
    );
    // The point of a breaker: a service that is down gets no more load.
    expect(refusedWork).not.toHaveBeenCalled();
  });

  it('stays closed below the minimum number of calls', async () => {
    const breaker = createBreaker();

    // 2 of 2 failed, so 100%, but the minimum is 3 calls. Without a minimum, one unlucky call right
    // after a start would cut off a healthy service.
    await failTimes(breaker, 2);

    await expect(breaker.execute(work)).resolves.toBe('ok');
  });

  it('stays closed at exactly the error threshold and opens above it', async () => {
    const breaker = createBreaker({ volumeThreshold: 4 });

    // 2 of 4 failed: exactly 50%, so the next call still runs.
    await breaker.execute(work);
    await breaker.execute(work);
    await failTimes(breaker, 2);
    await expect(breaker.execute(work)).resolves.toBe('ok');

    // 3 of 6 is 50% again, 4 of 7 is above it.
    await failTimes(breaker, 2);
    await expect(breaker.execute(work)).rejects.toBeInstanceOf(
      CircuitOpenError,
    );
  });

  it('forgets failures that are older than the window', async () => {
    const breaker = createBreaker();

    await failTimes(breaker, 2);
    vi.advanceTimersByTime(60_000);
    // 4 failures in total, but only these 2 are in the last 60 s. If the old ones still counted,
    // the third one would open the breaker.
    await failTimes(breaker, 2);

    await expect(breaker.execute(work)).resolves.toBe('ok');
  });

  it('closes again when the test call after the pause works', async () => {
    const breaker = createBreaker();

    await failTimes(breaker, 3);
    vi.advanceTimersByTime(30_000);

    // The half-open test call. It runs in any case, so it does not prove that the breaker closed.
    await expect(breaker.execute(work)).resolves.toBe('ok');
    // This one does.
    await expect(breaker.execute(work)).resolves.toBe('ok');
  });

  it('opens again when the test call fails', async () => {
    const breaker = createBreaker();

    await failTimes(breaker, 3);
    vi.advanceTimersByTime(30_000);
    // The half-open test call. While the service is down, one call per pause is all it gets.
    await failTimes(breaker, 1);

    await expect(breaker.execute(work)).rejects.toBeInstanceOf(
      CircuitOpenError,
    );
  });

  it('does not count errors that isFailure excludes', async () => {
    // Like a 404: the service answered, so it is healthy. Counting it, a burst of bad requests from
    // one user would open the breaker for everyone.
    const notFound = new Error('not found');
    const breaker = createBreaker({ isFailure: (error) => error !== notFound });

    await failTimes(breaker, 20, notFound);

    await expect(breaker.execute(work)).resolves.toBe('ok');
  });

  it('logs each state change with the name of the dependency', async () => {
    const breaker = createBreaker();

    // The third failure opens the breaker: first line.
    await failTimes(breaker, 3);
    // The pause ends, and the breaker goes half-open: second line.
    vi.advanceTimersByTime(30_000);
    // The test call works, and the breaker closes: third line.
    await breaker.execute(work);

    // The whole list is compared, so an extra line per call would fail too. pino writes the level
    // as a number: 40 is `warn`, 30 is `info`.
    expect(log.parsedLines()).toEqual([
      expect.objectContaining({
        level: 40,
        dependency: 'users',
        msg: expect.stringContaining('opened'),
      }),
      expect.objectContaining({
        level: 30,
        dependency: 'users',
        msg: expect.stringContaining('half-open'),
      }),
      expect.objectContaining({
        level: 30,
        dependency: 'users',
        msg: expect.stringContaining('closed'),
      }),
    ]);
  });

  it('refuses calls after shutdown and leaves no timer behind', async () => {
    const refusedWork = vi.fn();
    const breaker = createBreaker();
    // The timer of the window. Checked first, or the 0 below would prove nothing.
    expect(vi.getTimerCount()).toBe(1);

    breaker.shutdown();

    expect(vi.getTimerCount()).toBe(0);
    await expect(breaker.execute(refusedWork)).rejects.toThrow('shutdown');
    expect(refusedWork).not.toHaveBeenCalled();
  });
});
