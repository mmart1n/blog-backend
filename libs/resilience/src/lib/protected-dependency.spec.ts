import { captureLogger } from '@blog/observability/testing';
import { CircuitOpenError } from './circuit-breaker.ts';
import {
  createProtectedDependency,
  type ProtectedDependencyOptions,
} from './protected-dependency.ts';

const down = new Error('down');
const works = async () => 'ok';
const fails = () => Promise.reject(down);

const hangs = (signal: AbortSignal) =>
  // Like a stuck service: `resolve` is never called, so there is never an answer.
  new Promise<never>((_resolve, reject) => {
    // It ends only when somebody cancels it. When the signal fires, this function runs and rejects
    // with the reason, for example a `TimeoutError`. `fetch` does the same with a stuck server.
    signal.addEventListener('abort', () => reject(signal.reason));
  });

describe('createProtectedDependency', () => {
  const log = captureLogger();

  beforeEach(() => {
    log.clear();
  });

  const createUsers = (overrides: Partial<ProtectedDependencyOptions> = {}) =>
    createProtectedDependency({
      name: 'users',
      logger: log.logger,
      isRetryable: () => true,
      // Real but very short times. Fake timers don't help here: `AbortSignal.timeout` runs on a
      // clock inside Node that Vitest can't replace.
      baseDelayMs: 1,
      attemptTimeoutMs: 50,
      deadlineMs: 1_000,
      ...overrides,
    });

  it('retries an idempotent call and logs the retry', async () => {
    const work = vi.fn().mockRejectedValueOnce(down).mockResolvedValue('ok');

    await expect(
      createUsers().execute(work, { idempotent: true }),
    ).resolves.toBe('ok');

    expect(work).toHaveBeenCalledTimes(2);
    expect(log.onlyLine()).toEqual(
      expect.objectContaining({
        // 40 is `warn`.
        level: 40,
        dependency: 'users',
        attempt: 1,
        // The log must say why the call failed. If the code used the name `error` instead of `err`,
        // pino would write an empty `{}` here.
        err: expect.objectContaining({ message: 'down' }),
      }),
    );
  });

  it.each([{ call: undefined }, { call: {} }, { call: { idempotent: false } }])(
    'makes only one try when the call is $call',
    async ({ call }) => {
      const work = vi.fn().mockRejectedValue(down);

      await expect(createUsers().execute(work, call)).rejects.toBe(down);

      // A second try could save the same comment twice. So when the caller says nothing, we must not
      // repeat the call.
      expect(work).toHaveBeenCalledTimes(1);
    },
  );

  it('does not retry an error the caller calls not retryable', async () => {
    const work = vi.fn().mockRejectedValue(down);
    const users = createUsers({ isRetryable: (error) => error !== down });

    await expect(users.execute(work, { idempotent: true })).rejects.toBe(down);

    expect(work).toHaveBeenCalledTimes(1);
  });

  it('gives every try a new signal', async () => {
    // Collects the signal of each try, to look at them at the end.
    const signals: AbortSignal[] = [];
    const work = (signal: AbortSignal) => {
      signals.push(signal);
      // One signal in the list means that this is the 1st try. It is stuck until its 50 ms are over
      // and its signal fires. The 2nd try works.
      return signals.length === 1 ? hangs(signal) : works();
    };

    await expect(
      createUsers().execute(work, { idempotent: true }),
    ).resolves.toBe('ok');

    // Has each signal fired? The 1st: yes, its time ran out. The 2nd: no, it is a new one. If both
    // tries shared one signal, this would be [true, true], and a real `fetch` would stop at once on
    // the 2nd try, because its signal has already fired.
    expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
  });

  it('stops everything when the deadline is over', async () => {
    const work = vi.fn(hangs);
    // 100 tries of 50 ms each would take 5 s. The deadline allows only 120 ms.
    const users = createUsers({ attempts: 100, deadlineMs: 120 });

    await expect(users.execute(work, { idempotent: true })).rejects.toThrow(
      expect.objectContaining({ name: 'TimeoutError' }),
    );

    // 2 or 3 tries fit into 120 ms. The exact number depends on how fast the machine is, so the
    // test only checks that it is far below 100.
    expect(work.mock.calls.length).toBeLessThan(5);
  });

  it('neither retries nor runs a call the breaker refuses', async () => {
    const users = createUsers({ volumeThreshold: 3 });
    // One call is enough to open the breaker, because it makes 3 tries and each one counts.
    await expect(users.execute(fails, { idempotent: true })).rejects.toBe(down);
    // Forget the "retrying" lines of that call.
    log.clear();
    const refusedWork = vi.fn();

    await expect(
      users.execute(refusedWork, { idempotent: true }),
    ).rejects.toBeInstanceOf(CircuitOpenError);

    expect(refusedWork).not.toHaveBeenCalled();
    // No new "retrying" line. The breaker stays open for 30 s, so a retry a moment later would be
    // refused as well.
    expect(log.lines).toEqual([]);
  });

  it.each([{ idempotent: true }, { idempotent: false }])(
    "stops with the user's own reason when they leave (idempotent: $idempotent)",
    async ({ idempotent }) => {
      const reason = new Error('user left');
      const controller = new AbortController();
      const work = vi.fn(() => {
        // The user leaves while the work is running.
        controller.abort(reason);
        // The work then fails with an error of its own, as `fetch` or gRPC would. It is a different
        // error on purpose: so the check below proves that the caller gets the user's reason.
        return Promise.reject(new Error('request cancelled'));
      });

      await expect(
        createUsers().execute(work, { idempotent, signal: controller.signal }),
      ).rejects.toBe(reason);

      // No retry, and no line about one: nobody is waiting for the answer any more.
      expect(work).toHaveBeenCalledTimes(1);
      expect(log.lines).toEqual([]);
    },
  );

  it('does not count users who leave as failures', async () => {
    const users = createUsers({ volumeThreshold: 3 });

    for (let i = 0; i < 5; i++) {
      const reason = new Error('user left');
      const controller = new AbortController();
      const leaves = () => {
        controller.abort(reason);
        return Promise.reject(new Error('request cancelled'));
      };
      await expect(
        users.execute(leaves, { signal: controller.signal }),
      ).rejects.toBe(reason);
    }

    // The service was healthy all the time. If those 5 counted as failures, the breaker would be
    // open now, and everyone else would be refused.
    await expect(users.execute(works)).resolves.toBe('ok');
  });

  it('counts timeouts as failures, also when the user could have left', async () => {
    const users = createUsers({ volumeThreshold: 3, attemptTimeoutMs: 5 });
    // The user has a signal but never fires it: they are still waiting. The calls end because the
    // service is stuck, and that is the service's fault.
    const { signal } = new AbortController();

    for (let i = 0; i < 3; i++) {
      await expect(users.execute(hangs, { signal })).rejects.toThrow(
        expect.objectContaining({ name: 'TimeoutError' }),
      );
    }

    await expect(users.execute(works)).rejects.toBeInstanceOf(CircuitOpenError);
  });

  it("still asks the caller's isFailure", async () => {
    const users = createUsers({
      volumeThreshold: 3,
      // Our code gives the breaker an `isFailure` of its own, for the users who leave. This one
      // must still be asked for all other errors.
      isFailure: (error) => error !== down,
    });

    for (let i = 0; i < 5; i++) {
      await expect(users.execute(fails)).rejects.toBe(down);
    }

    await expect(users.execute(works)).resolves.toBe('ok');
  });

  it('refuses calls after shutdown', async () => {
    const users = createUsers();
    const refusedWork = vi.fn();

    users.shutdown();

    await expect(users.execute(refusedWork)).rejects.toThrow('shutdown');
    expect(refusedWork).not.toHaveBeenCalled();
  });
});
