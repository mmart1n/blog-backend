import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { ErrorCode } from '@blog/contracts';
import { captureLogger } from '@blog/observability/testing';
import { createCognito, createCognitoClient } from './cognito.ts';

// These tests use the real AWS SDK against a small fake Cognito: an HTTP server that gives the
// answer a test asks for. So the SDK's own work is tested too, such as turning an answer into a
// `UserNotFoundException`. And it can play cases that Floci can't, such as an overloaded Cognito.

const EMAIL = 'ann@example.com';
const PASSWORD = 'Password1!';
const CODE = '012345';

const REGISTER_INPUT = {
  email: EMAIL,
  password: PASSWORD,
  givenName: 'Ann',
  familyName: 'Lee',
};
const CONFIRM_INPUT = { email: EMAIL, confirmationCode: CODE };
const RESEND_INPUT = { email: EMAIL };
const LOGIN_INPUT = { email: EMAIL, password: PASSWORD, rememberMe: true };
const REFRESH_TOKEN = 'refresh-token-1';

// What Cognito sends after a successful login. Only the ID token has to be a real JWT
// (`header.payload.signature`), because it is the only one that we read.
const ID_TOKEN_PAYLOAD = Buffer.from(
  JSON.stringify({
    sub: 'user-1',
    email: EMAIL,
    given_name: 'Ann',
    family_name: 'Lee',
  }),
).toString('base64url');
const LOGIN_TOKENS = {
  IdToken: `header.${ID_TOKEN_PAYLOAD}.signature`,
  AccessToken: 'access-token-1',
  RefreshToken: REFRESH_TOKEN,
};

// What Cognito sends when it refuses a call: the error's name, and a text.
interface CognitoError {
  name: string;
  message?: string;
  status?: number;
}

const WRONG_CLIENT_SECRET: CognitoError = {
  name: 'NotAuthorizedException',
  message: 'Unable to verify secret hash for client test-client',
};

describe('createCognito', () => {
  let server: Server;
  let client: CognitoIdentityProviderClient;
  let cognito: ReturnType<typeof createCognito>;
  // The error that the fake Cognito answers with. `undefined` means success.
  let nextError: CognitoError | undefined;
  // What the fake Cognito answers with on success. Only `login` reads something from it.
  let nextAnswer: Record<string, unknown>;
  // Every request that reached the fake Cognito.
  let received: { operation: string; body: Record<string, unknown> }[];

  const log = captureLogger();

  function buildCognito(cognitoClient: CognitoIdentityProviderClient) {
    return createCognito({
      client: cognitoClient,
      clientId: 'test-client',
      clientSecret: 'test-secret',
      logger: log.logger,
    });
  }

  beforeAll(async () => {
    server = createServer((req, res) => {
      // A plain Node server has no `req.body`, that is something Express adds. The body arrives in
      // pieces, one `data` event per piece, so we put them together here. `end` means that the last
      // piece has arrived, and only then the JSON is complete.
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        received.push({
          // All calls to Cognito go to the same URL (`POST /`). Which one it is stands in this
          // header, for example `AWSCognitoIdentityProviderService.SignUp`. We keep only the part
          // after the dot: `SignUp`.
          operation:
            String(req.headers['x-amz-target']).split('.').at(-1) ?? '',
          body: JSON.parse(body),
        });

        // The status: 200 for a success. For an error, the one the test asks for, or else 400,
        // which Cognito uses for almost every error.
        res.writeHead(nextError ? (nextError.status ?? 400) : 200, {
          // The JSON format that AWS uses for Cognito, so the answer looks like a real one.
          'content-type': 'application/x-amz-json-1.1',
        });
        // Sends the body and finishes the answer. Without `end`, the SDK would keep waiting for more.
        res.end(
          // The body, in Cognito's format. `__type` is the error's name: the SDK reads it and creates
          // the matching class, for example `UserNotFoundException`.
          JSON.stringify(
            nextError
              ? { __type: nextError.name, message: nextError.message ?? 'no' }
              : nextAnswer,
          ),
        );
      });
    });

    // `listen` returns at once, before the server is ready, and calls the function it is given when
    // it is. Wrapped in a promise, we can `await` that moment. Port 0 means "any free port", so the
    // tests never collide with something else that is running.
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as AddressInfo;
    client = createCognitoClient({
      region: 'eu-central-1',
      endpoint: `http://127.0.0.1:${port}`,
    });
  });

  afterAll(async () => {
    client.destroy();
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    nextError = undefined;
    nextAnswer = {};
    received = [];
    log.clear();
    // A new one for each test, because it holds the circuit breaker. Otherwise the outages of one
    // test could open it for the next.
    cognito = buildCognito(client);
  });

  afterEach(() => {
    // The circuit breaker has a timer that runs in the background. `beforeEach` creates a new
    // breaker for every test, so without this, each test would leave a running timer behind.
    cognito.shutdown();
  });

  // The fields that `register`, `confirm` and `resendCode` must send. The hash is the fixed value
  // from `secret-hash.spec.ts`, for the same email, client id and secret.
  const IDENTITY = {
    ClientId: 'test-client',
    SecretHash: 'b5JEY1oRrMzbFRlrpOAY7em6eBqoImOF9OLPqmDHQX0=',
    Username: EMAIL,
  };

  describe('what is sent', () => {
    it('register sends the email, the password and the names', async () => {
      await cognito.register(REGISTER_INPUT);

      expect(received).toEqual([
        {
          operation: 'SignUp',
          body: {
            ...IDENTITY,
            Password: PASSWORD,
            UserAttributes: [
              { Name: 'given_name', Value: 'Ann' },
              { Name: 'family_name', Value: 'Lee' },
            ],
          },
        },
      ]);
    });

    it('confirm sends the email and the code', async () => {
      await cognito.confirm(CONFIRM_INPUT);

      expect(received).toEqual([
        {
          operation: 'ConfirmSignUp',
          body: { ...IDENTITY, ConfirmationCode: CODE },
        },
      ]);
    });

    it('resendCode sends the email', async () => {
      await cognito.resendCode(RESEND_INPUT);

      expect(received).toEqual([
        { operation: 'ResendConfirmationCode', body: IDENTITY },
      ]);
    });

    it('login sends the email, the password and the hash of the secret', async () => {
      nextAnswer = { AuthenticationResult: LOGIN_TOKENS };

      await cognito.login(LOGIN_INPUT);

      // The hash, never the secret itself: with the secret here, Cognito would refuse every login.
      // `rememberMe` is missing on purpose. It is about our session, and Cognito doesn't know it.
      expect(received).toEqual([
        {
          operation: 'InitiateAuth',
          body: {
            ClientId: 'test-client',
            AuthFlow: 'USER_PASSWORD_AUTH',
            AuthParameters: {
              USERNAME: EMAIL,
              PASSWORD,
              SECRET_HASH: IDENTITY.SecretHash,
            },
          },
        },
      ]);
    });

    it('revokeToken sends the token and the secret itself', async () => {
      await cognito.revokeToken(REFRESH_TOKEN);

      // The only call that wants the secret and not a hash of it.
      expect(received).toEqual([
        {
          operation: 'RevokeToken',
          body: {
            ClientId: 'test-client',
            ClientSecret: 'test-secret',
            Token: REFRESH_TOKEN,
          },
        },
      ]);
    });
  });

  describe('register', () => {
    it('hides that the email is already registered', async () => {
      nextError = { name: 'UsernameExistsException' };

      // The same result as for a new email. Otherwise anyone could find out who has an account.
      await expect(cognito.register(REGISTER_INPUT)).resolves.toBeUndefined();
      // We still want to know. The log line is the only place that shows it.
      expect(log.onlyLine()['msg']).toBe(
        'Registration refused, email already registered',
      );
    });

    it.each([
      // The email could not be sent.
      'CodeDeliveryFailureException',
      // Cognito has reached its limit of emails.
      'LimitExceededException',
    ])(
      'succeeds with a warning when the code email could not be sent (%s)',
      async (name) => {
        nextError = { name };

        // The account exists, and the user can ask for a new code. An error would also show that the
        // email is new, because a taken one never gets this far: it always succeeds.
        await expect(cognito.register(REGISTER_INPUT)).resolves.toBeUndefined();

        expect(log.onlyLine()).toMatchObject({
          // 40 is `warn` in pino. Not an `info`, because this user is waiting for a code that did not
          // arrive.
          level: 40,
          msg: 'User registered, but the code email could not be sent',
        });
      },
    );

    it('does not hide a password that only Cognito refuses', async () => {
      nextError = { name: 'InvalidPasswordException' };

      // Our schema has already accepted this password, so our rules and Cognito's are no longer the
      // same. That needs a fix by us, so the error must come out.
      await expect(cognito.register(REGISTER_INPUT)).rejects.toMatchObject({
        name: 'InvalidPasswordException',
      });
    });
  });

  describe('confirm', () => {
    it.each([
      'CodeMismatchException',
      'ExpiredCodeException',
      'UserNotFoundException',
      'NotAuthorizedException',
      'TooManyFailedAttemptsException',
      'LimitExceededException',
    ])('answers AUTH_CODE_INVALID for %s', async (name) => {
      nextError = { name };

      // One answer for all of them. With different ones, someone could send any code with Ann's
      // email and learn from the error whether she has an account.
      await expect(cognito.confirm(CONFIRM_INPUT)).rejects.toMatchObject({
        status: 400,
        code: ErrorCode.AUTH_CODE_INVALID,
      });
    });
  });

  describe('resendCode', () => {
    it.each([
      // No account has this email.
      'UserNotFoundException',
      // The account is already confirmed: the first is Floci's answer, the second may be AWS's.
      'NotAuthorizedException',
      'InvalidParameterException',
    ])('hides that no account is waiting for a code (%s)', async (name) => {
      nextError = { name };

      await expect(cognito.resendCode(RESEND_INPUT)).resolves.toBeUndefined();
      expect(log.onlyLine()['msg']).toBe(
        'No new code sent, no account is waiting for one',
      );
    });

    it.each(['LimitExceededException', 'CodeDeliveryFailureException'])(
      'hides that the code could not be sent (%s)',
      async (name) => {
        nextError = { name };

        // Only an account that exists can get these two, so an error would show that it exists.
        await expect(cognito.resendCode(RESEND_INPUT)).resolves.toBeUndefined();
        expect(log.onlyLine()['msg']).toBe('The new code could not be sent');
      },
    );
  });

  describe('login', () => {
    it('returns the user and the two tokens for the session', async () => {
      nextAnswer = { AuthenticationResult: LOGIN_TOKENS };

      // Without the ID token. We have read the user from it and don't need it anymore.
      await expect(cognito.login(LOGIN_INPUT)).resolves.toEqual({
        userId: 'user-1',
        email: EMAIL,
        givenName: 'Ann',
        familyName: 'Lee',
        role: 'user',
        accessToken: 'access-token-1',
        refreshToken: REFRESH_TOKEN,
      });
    });

    it.each([
      // The password is wrong.
      'NotAuthorizedException',
      // No account has this email.
      'UserNotFoundException',
      'UserNotConfirmedException',
      'PasswordResetRequiredException',
    ])('answers AUTH_CREDENTIALS_INVALID for %s', async (name) => {
      nextError = { name };

      // One answer for all of them. With different ones, anyone could find out who is registered.
      await expect(cognito.login(LOGIN_INPUT)).rejects.toMatchObject({
        status: 401,
        code: ErrorCode.AUTH_CREDENTIALS_INVALID,
      });
      // The real reason is only in the log. 30 is `info` in pino: a typo in a password is normal.
      expect(log.onlyLine()).toMatchObject({
        level: 30,
        msg: 'Login refused',
        err: { type: name },
      });
    });

    it.each(['IdToken', 'AccessToken', 'RefreshToken'])(
      'throws if Cognito sends no %s',
      async (token) => {
        nextAnswer = {
          AuthenticationResult: { ...LOGIN_TOKENS, [token]: undefined },
        };

        await expect(cognito.login(LOGIN_INPUT)).rejects.toThrow(
          'Cognito accepted the login but sent no tokens',
        );
      },
    );

    it('throws if Cognito wants one more step from the user', async () => {
      // This is what Cognito sends if someone turns on a second factor in the user pool. The password
      // was right, but the user must not be logged in yet.
      nextAnswer = { ChallengeName: 'SOFTWARE_TOKEN_MFA', Session: 'step-1' };

      await expect(cognito.login(LOGIN_INPUT)).rejects.toThrow(
        'Cognito accepted the login but sent no tokens',
      );
    });
  });

  describe('revokeToken', () => {
    it.each<CognitoError>([
      // Cognito is down.
      { name: 'InternalErrorException', status: 500 },
      // Our mistake. The other calls throw for this one.
      WRONG_CLIENT_SECRET,
      { name: 'ResourceNotFoundException' },
    ])('only logs a warning for $name', async (error) => {
      nextError = error;

      // Our session is already deleted at this point, so the user is logged out. An error would tell
      // them the opposite.
      await expect(cognito.revokeToken(REFRESH_TOKEN)).resolves.toBeUndefined();
      // 40 is `warn` in pino. The token stays valid at Cognito, so we want to see this.
      expect(log.onlyLine()).toMatchObject({
        level: 40,
        msg: 'Refresh token could not be cancelled at logout',
      });
    });
  });

  // The rest is the same for these four calls, so each test runs once per call. `revokeToken` is not
  // one of them, because it never throws.
  describe.each([
    { call: 'register', run: () => cognito.register(REGISTER_INPUT) },
    { call: 'confirm', run: () => cognito.confirm(CONFIRM_INPUT) },
    { call: 'resendCode', run: () => cognito.resendCode(RESEND_INPUT) },
    { call: 'login', run: () => cognito.login(LOGIN_INPUT) },
  ])('$call', ({ run }) => {
    it('does not hide a wrong client secret', async () => {
      nextError = WRONG_CLIENT_SECRET;

      // The same error name as "already confirmed", which `confirm` and `resendCode` do hide, and as
      // "wrong password" in `login`. If they hid this one too, registration and login would be broken
      // for everyone, and we would not know.
      await expect(run()).rejects.toMatchObject({
        name: 'NotAuthorizedException',
      });
    });

    it('does not hide an error we do not expect', async () => {
      // For example a wrong user pool in the config.
      nextError = { name: 'ResourceNotFoundException' };

      await expect(run()).rejects.toMatchObject({
        name: 'ResourceNotFoundException',
      });
    });

    it.each<CognitoError>([
      { name: 'InternalErrorException', status: 500 },
      { name: 'ServiceUnavailable', status: 503 },
      // AWS sends this one with status 400, as if it were our mistake.
      { name: 'TooManyRequestsException', status: 400 },
    ])('answers AUTH_UNAVAILABLE for $name ($status)', async (error) => {
      nextError = error;

      await expect(run()).rejects.toMatchObject({
        status: 503,
        code: ErrorCode.AUTH_UNAVAILABLE,
      });
      // Sent once. The SDK would send it 3 times by itself, and a repeated `confirm` could tell a
      // user with the right code that it is wrong.
      expect(received).toHaveLength(1);
    });
  });

  it('answers AUTH_UNAVAILABLE when Cognito cannot be reached', async () => {
    // Nothing listens on port 1, so the connection is refused at once.
    const unreachableClient = createCognitoClient({
      region: 'eu-central-1',
      endpoint: 'http://127.0.0.1:1',
    });
    const unreachable = buildCognito(unreachableClient);

    await expect(unreachable.register(REGISTER_INPUT)).rejects.toMatchObject({
      status: 503,
      code: ErrorCode.AUTH_UNAVAILABLE,
    });

    unreachable.shutdown();
    unreachableClient.destroy();
  });

  it('gives every call a signal that can cancel it', async () => {
    const send = vi.spyOn(client, 'send');
    nextAnswer = { AuthenticationResult: LOGIN_TOKENS };

    await cognito.register(REGISTER_INPUT);
    await cognito.confirm(CONFIRM_INPUT);
    await cognito.resendCode(RESEND_INPUT);
    await cognito.login(LOGIN_INPUT);
    await cognito.revokeToken(REFRESH_TOKEN);

    // Without the signal, a call that hangs would go on after our 5 s limit. Checking the signal
    // takes no time, while waiting for the limit would make the test 5 s long. That the signal
    // really fires in time is tested in `libs/resilience`.
    //
    // `mock.calls` holds the arguments of every `send` call: first the command, then the options.
    // We skip the command and take the signal out of the options, so `signals` has one per call.
    const signals = send.mock.calls.map(
      ([, options]) => (options as { abortSignal?: unknown }).abortSignal,
    );
    expect(signals).toEqual([
      expect.any(AbortSignal),
      expect.any(AbortSignal),
      expect.any(AbortSignal),
      expect.any(AbortSignal),
      expect.any(AbortSignal),
    ]);
    send.mockRestore();
  });

  describe('circuit breaker', () => {
    it('stops calling Cognito after repeated outages, for all calls', async () => {
      nextError = { name: 'InternalErrorException', status: 500 };
      for (let i = 0; i < 10; i++) {
        await expect(cognito.register(REGISTER_INPUT)).rejects.toThrow();
      }
      expect(received).toHaveLength(10);

      // Cognito is fine again, but the breaker is open now and doesn't ask. `confirm` was never
      // called before, so this also shows that the calls share one breaker.
      nextError = undefined;
      await expect(cognito.confirm(CONFIRM_INPUT)).rejects.toMatchObject({
        status: 503,
        code: ErrorCode.AUTH_UNAVAILABLE,
      });
      expect(received).toHaveLength(10);
    });

    it('stays closed when many users send a wrong code', async () => {
      nextError = { name: 'CodeMismatchException' };
      for (let i = 0; i < 20; i++) {
        await expect(cognito.confirm(CONFIRM_INPUT)).rejects.toThrow();
      }

      // Cognito is healthy, so everyone else can still register. If wrong codes counted as
      // failures, a few users with typos could block registration for 30 seconds.
      nextError = undefined;
      await expect(cognito.register(REGISTER_INPUT)).resolves.toBeUndefined();
    });

    it('stays closed when many logins have a wrong password', async () => {
      nextError = { name: 'NotAuthorizedException' };
      for (let i = 0; i < 20; i++) {
        await expect(cognito.login(LOGIN_INPUT)).rejects.toThrow();
      }

      // Otherwise someone could send wrong passwords on purpose, and nobody could log in.
      nextError = undefined;
      nextAnswer = { AuthenticationResult: LOGIN_TOKENS };
      await expect(cognito.login(LOGIN_INPUT)).resolves.toMatchObject({
        userId: 'user-1',
      });
    });
  });

  it('never logs the email, the password, the code, the token or the secret', async () => {
    // Every error that writes a log line, for all calls. Whether a call throws doesn't matter
    // here, so `allSettled`, which waits for all of them and never fails.
    for (const name of [
      'UsernameExistsException',
      'CodeDeliveryFailureException',
      'UserNotFoundException',
      'LimitExceededException',
    ]) {
      nextError = { name };
      await Promise.allSettled([
        cognito.register(REGISTER_INPUT),
        cognito.confirm(CONFIRM_INPUT),
        cognito.resendCode(RESEND_INPUT),
        cognito.login(LOGIN_INPUT),
        cognito.revokeToken(REFRESH_TOKEN),
      ]);
    }

    // First make sure that something was logged. With an empty log, the checks below would pass
    // without checking anything.
    expect(log.lines.length).toBeGreaterThan(0);
    expect(log.output()).not.toContain(EMAIL);
    expect(log.output()).not.toContain(PASSWORD);
    expect(log.output()).not.toContain(CODE);
    expect(log.output()).not.toContain(REFRESH_TOKEN);
    expect(log.output()).not.toContain('test-secret');
  });
});
