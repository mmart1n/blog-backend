import { ErrorCode } from '@blog/contracts';
import { AppError, ServiceUnavailableError } from '@blog/http';
import { captureLogger } from '@blog/observability/testing';
import type { Session } from '../session/session.schema.ts';
import type { SessionStore } from '../session/session-store.ts';
import { createAuthService, toUserInfo } from './auth.service.ts';
import type { Cognito } from './cognito.ts';

// Cognito and the session store are stand-ins here. These tests are about what the service itself
// does: the order of the steps, and what happens when one of them fails.

const LOGIN_INPUT = {
  email: 'ann@example.com',
  password: 'Password1!',
  rememberMe: true,
};

// What `cognito.login` returns.
const COGNITO_USER = {
  userId: 'user-1',
  email: 'ann@example.com',
  givenName: 'Ann',
  familyName: 'Lee',
  role: 'user' as const,
  accessToken: 'access-token-1',
  refreshToken: 'refresh-token-1',
};

const COOKIE_VALUES = { sessionId: 'session-id-1', csrfToken: 'csrf-1' };

const SESSION: Session = {
  ...COGNITO_USER,
  csrfToken: 'csrf-1',
  rememberMe: true,
  createdAt: 1_800_000_000_000,
};

const USER_INFO = {
  user: {
    id: 'user-1',
    email: 'ann@example.com',
    givenName: 'Ann',
    familyName: 'Lee',
    role: 'user',
  },
};

const REDIS_DOWN = new ServiceUnavailableError(ErrorCode.AUTH_UNAVAILABLE);

function setup() {
  const log = captureLogger();
  // Only the calls that the service needs. If it called another one, the test would fail.
  const cognito = {
    login: vi.fn<Cognito['login']>().mockResolvedValue(COGNITO_USER),
    revokeToken: vi.fn<Cognito['revokeToken']>().mockResolvedValue(undefined),
  };
  const sessionStore = {
    create: vi.fn<SessionStore['create']>().mockResolvedValue(COOKIE_VALUES),
    delete: vi.fn<SessionStore['delete']>().mockResolvedValue(SESSION),
  };
  const service = createAuthService({
    cognito: cognito as unknown as Cognito,
    sessionStore: sessionStore as unknown as SessionStore,
    logger: log.logger,
  });

  return { service, cognito, sessionStore, log };
}

describe('toUserInfo', () => {
  it('returns only what the browser may know', () => {
    // A whole session goes in, with both Cognito tokens and the CSRF value. `toEqual` fails for every
    // field too many, so none of them can get out.
    expect(toUserInfo(SESSION)).toEqual(USER_INFO);
  });
});

describe('login', () => {
  it('returns the user and the values for the cookies', async () => {
    const { service } = setup();

    // `toEqual` again: a token in here would end up close to the answer.
    await expect(service.login(LOGIN_INPUT)).resolves.toEqual({
      userInfo: USER_INFO,
      ...COOKIE_VALUES,
    });
  });

  it.each([true, false])(
    'stores the user, the tokens and rememberMe = %s in the session',
    async (rememberMe) => {
      const { service, sessionStore } = setup();

      await service.login({ ...LOGIN_INPUT, rememberMe });

      // `rememberMe` decides whether the session lives 24 hours or 30 days. The password must not be
      // in here, we never store it.
      expect(sessionStore.create).toHaveBeenCalledExactlyOnceWith({
        ...COGNITO_USER,
        rememberMe,
      });
    },
  );

  it('creates no session when Cognito refuses the login', async () => {
    const { service, cognito, sessionStore, log } = setup();
    const refused = new AppError({
      status: 401,
      code: ErrorCode.AUTH_CREDENTIALS_INVALID,
    });
    cognito.login.mockRejectedValue(refused);

    // The most important rule of a login: no session without the right password.
    await expect(service.login(LOGIN_INPUT)).rejects.toBe(refused);
    expect(sessionStore.create).not.toHaveBeenCalled();
    expect(log.lines).toEqual([]);
  });

  it('fails when the session can not be stored', async () => {
    const { service, sessionStore, log } = setup();
    sessionStore.create.mockRejectedValue(REDIS_DOWN);

    await expect(service.login(LOGIN_INPUT)).rejects.toBe(REDIS_DOWN);
    // No "User logged in" either, because nobody is.
    expect(log.lines).toEqual([]);
  });
});

describe('logout', () => {
  it('deletes the session first and then cancels its refresh token', async () => {
    const { service, cognito, sessionStore } = setup();

    await service.logout('session-id-1');

    expect(sessionStore.delete).toHaveBeenCalledExactlyOnceWith('session-id-1');
    // The token of this session, so the user's other devices stay logged in.
    expect(cognito.revokeToken).toHaveBeenCalledExactlyOnceWith(
      'refresh-token-1',
    );
    // The other way round, a crash in between would leave a session whose token is already
    // cancelled. It would work for up to an hour and then break.
    expect(sessionStore.delete).toHaveBeenCalledBefore(cognito.revokeToken);
  });

  it('waits until the refresh token is cancelled', async () => {
    const { service, cognito } = setup();
    // A call to Cognito that is finished only when the test says so.
    let finishRevocation: () => void = () => undefined;
    cognito.revokeToken.mockReturnValue(
      new Promise<void>((resolve) => {
        finishRevocation = resolve;
      }),
    );

    let finished = false;
    const logout = service.logout('session-id-1').then(() => {
      finished = true;
    });
    // Gives the service time to go on, if it does not wait.
    await new Promise((resolve) => setImmediate(resolve));

    // Without the `await` in the service, the request would be over by now. If the gateway stopped at
    // this moment, it would close the connection to Cognito, and the token would stay valid.
    expect(finished).toBe(false);

    finishRevocation();
    await logout;
  });

  it('does nothing when the session no longer exists', async () => {
    const { service, cognito, sessionStore, log } = setup();
    sessionStore.delete.mockResolvedValue(undefined);

    // For example a logout in two tabs. The second one is not an error.
    await expect(service.logout('session-id-1')).resolves.toBeUndefined();
    expect(cognito.revokeToken).not.toHaveBeenCalled();
    expect(log.lines).toEqual([]);
  });

  it('fails when Redis is down, and leaves the token alone', async () => {
    const { service, cognito, sessionStore, log } = setup();
    sessionStore.delete.mockRejectedValue(REDIS_DOWN);

    // The error must come out. The controller then keeps the cookies, and the session can still be
    // ended by a later request.
    await expect(service.logout('session-id-1')).rejects.toBe(REDIS_DOWN);
    expect(cognito.revokeToken).not.toHaveBeenCalled();
    expect(log.lines).toEqual([]);
  });
});

it('logs the user id at login and logout, and nothing personal or secret', async () => {
  const { service, log } = setup();

  await service.login(LOGIN_INPUT);
  await service.logout('session-id-1');

  // 30 is `info` in pino.
  expect(log.parsedLines()).toMatchObject([
    { level: 30, userId: 'user-1', msg: 'User logged in' },
    { level: 30, userId: 'user-1', msg: 'User logged out' },
  ]);
  // Whoever has the session id or a token is this user, and many people can read a log.
  for (const secret of [
    'ann@example.com',
    'Password1!',
    'session-id-1',
    'csrf-1',
    'access-token-1',
    'refresh-token-1',
  ]) {
    expect(log.output()).not.toContain(secret);
  }
});
