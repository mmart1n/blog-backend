import { retry, type RetryOptions } from './retry.ts';

const down = new Error('down');

// Small waits, so the tests are fast. A test passes only what it wants to change.
const options = (overrides: Partial<RetryOptions> = {}): RetryOptions => ({
  attempts: 3,
  baseDelayMs: 10,
  maxDelayMs: 25,
  isRetryable: () => true,
  ...overrides,
});

// No test measures time: a slow CI machine would make it fail now and then. The waits are read
// from `onRetry` instead, which gets the exact number of milliseconds.
describe('retry', () => {
  // Puts the real `Math.random` back after the tests that replace it.
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // The normal case must cost nothing: one call, no wait.
  it('returns the result of the first call when it works', async () => {
    const work = vi.fn().mockResolvedValue('ok');
    const onRetry = vi.fn();

    await expect(retry(work, options({ onRetry }))).resolves.toBe('ok');
    expect(work).toHaveBeenCalledTimes(1);
    expect(onRetry).not.toHaveBeenCalled();
  });

  // The reason `retry` exists: the user never notices a failure that passes by itself.
  it('tries again after a failure and returns the result', async () => {
    const work = vi
      .fn()
      .mockRejectedValueOnce(down)
      .mockRejectedValueOnce(down)
      .mockResolvedValue('ok');

    await expect(retry(work, options())).resolves.toBe('ok');
    expect(work).toHaveBeenCalledTimes(3);
  });

  // `attempts` counts the first call too: 3 means 3 calls, not 1 + 3. `toBe` checks that it is the
  // same error object, so the caller sees the real failure and not a wrapped one.
  it('throws the last error, unchanged, when every try fails', async () => {
    const lastError = new Error('still down');
    const work = vi
      .fn()
      .mockRejectedValueOnce(down)
      .mockRejectedValueOnce(down)
      .mockRejectedValue(lastError);
    const onRetry = vi.fn();

    await expect(retry(work, options({ onRetry }))).rejects.toBe(lastError);
    expect(work).toHaveBeenCalledTimes(3);
    // Two waits for three calls: waiting after the last one would only delay the error.
    expect(onRetry).toHaveBeenCalledTimes(2);
  });

  // A 400 fails the same way every time, so a retry would only add load.
  it('does not retry an error that cannot pass', async () => {
    const badRequest = new Error('bad request');
    const work = vi.fn().mockRejectedValue(badRequest);
    const isRetryable = vi.fn().mockReturnValue(false);

    await expect(retry(work, options({ isRetryable }))).rejects.toBe(
      badRequest,
    );
    expect(work).toHaveBeenCalledTimes(1);
    expect(isRetryable).toHaveBeenCalledWith(badRequest);
  });

  // Backoff: the longest possible wait doubles (10, 20) and stops at the cap (25, not 40). Full
  // jitter: the real wait is anywhere between 0 and that. If someone removes the `Math.random()`,
  // every client comes back at the same moment, and the first two rows fail.
  it.each([
    { random: 0, delays: [0, 0, 0] },
    { random: 0.5, delays: [5, 10, 12.5] },
    { random: 1, delays: [10, 20, 25] },
  ])(
    'waits a random part of the growing, capped backoff (random = $random)',
    async ({ random, delays }) => {
      vi.spyOn(Math, 'random').mockReturnValue(random);
      const work = vi.fn().mockRejectedValue(down);
      const onRetry = vi.fn();

      await expect(retry(work, options({ attempts: 4, onRetry }))).rejects.toBe(
        down,
      );
      expect(onRetry.mock.calls.map(([info]) => info.delayMs)).toEqual(delays);
    },
  );

  // `Retry-After`: the server's wait is used exactly, never shortened by the jitter, or we would
  // come back too early. 0 means "right away", not "nothing asked". A date that has already passed
  // gives a negative wait. `random` is fixed at 0.5, so the backoff would be 5 and is easy to tell
  // apart from every expected value.
  it.each([
    { requested: 20, expected: 20 },
    { requested: 0, expected: 0 },
    { requested: -5, expected: 0 },
  ])(
    'waits as long as the server asked ($requested ms)',
    async ({ requested, expected }) => {
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
      const work = vi.fn().mockRejectedValueOnce(down).mockResolvedValue('ok');
      const requestedDelayMs = vi.fn().mockReturnValue(requested);
      const onRetry = vi.fn();

      await expect(
        retry(work, options({ requestedDelayMs, onRetry })),
      ).resolves.toBe('ok');
      expect(requestedDelayMs).toHaveBeenCalledWith(down);
      expect(onRetry).toHaveBeenCalledExactlyOnceWith({
        attempt: 1,
        delayMs: expected,
        error: down,
      });
    },
  );

  // Most errors carry no `Retry-After`. They must still get the backoff, even though the caller
  // did pass a `requestedDelayMs` function.
  it('uses the backoff when the error asks for no wait', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const work = vi.fn().mockRejectedValueOnce(down).mockResolvedValue('ok');
    const onRetry = vi.fn();

    await expect(
      retry(work, options({ requestedDelayMs: () => undefined, onRetry })),
    ).resolves.toBe('ok');
    expect(onRetry).toHaveBeenCalledExactlyOnceWith({
      attempt: 1,
      delayMs: 5,
      error: down,
    });
  });

  // 26 is just above `maxDelayMs`: waiting would hang the user, coming back earlier would ignore
  // the server. NaN is an unreadable header, which a timer would treat as 1 ms.
  it.each([{ requested: 26 }, { requested: NaN }])(
    'gives up when the requested wait is $requested',
    async ({ requested }) => {
      const work = vi.fn().mockRejectedValue(down);

      await expect(
        retry(work, options({ requestedDelayMs: () => requested })),
      ).rejects.toBe(down);
      expect(work).toHaveBeenCalledTimes(1);
    },
  );

  // Nobody waits for the answer any more, so the call must not even start.
  it('never calls the work when already cancelled', async () => {
    const reason = new Error('user left');
    const work = vi.fn().mockResolvedValue('ok');

    await expect(
      retry(work, options({ signal: AbortSignal.abort(reason) })),
    ).rejects.toBe(reason);
    expect(work).not.toHaveBeenCalled();
  });

  // The wait is a full minute, and the cancel comes 10 ms into it. If the signal does not reach the
  // timer, the test hits Vitest's 5 s limit and fails. The caller must get the signal's own
  // reason, not the timer's general `AbortError`.
  it('stops waiting as soon as it is cancelled', async () => {
    const reason = new Error('user left');
    const controller = new AbortController();
    const work = vi.fn().mockRejectedValue(down);

    await expect(
      retry(
        work,
        options({
          signal: controller.signal,
          maxDelayMs: 60_000,
          requestedDelayMs: () => 60_000,
          // `onRetry` runs just before the wait starts.
          onRetry: () => {
            setTimeout(() => controller.abort(reason), 10);
          },
        }),
      ),
    ).rejects.toBe(reason);
    expect(work).toHaveBeenCalledTimes(1);
  });

  // The cancel comes after the check at the top of the loop. Without the second check, the log
  // would say "retrying" for a retry that never happens.
  it('does not report a retry when cancelled during the work', async () => {
    const reason = new Error('user left');
    const controller = new AbortController();
    const work = vi.fn().mockImplementation(async () => {
      controller.abort(reason);
      throw down;
    });
    const onRetry = vi.fn();

    await expect(
      retry(work, options({ signal: controller.signal, onRetry })),
    ).rejects.toBe(reason);
    expect(onRetry).not.toHaveBeenCalled();
  });
});
