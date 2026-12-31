import {
  CodeDeliveryFailureException,
  CodeMismatchException,
  CognitoIdentityProviderClient,
  CognitoIdentityProviderServiceException,
  ConfirmSignUpCommand,
  ExpiredCodeException,
  InitiateAuthCommand,
  InvalidParameterException,
  LimitExceededException,
  NotAuthorizedException,
  PasswordResetRequiredException,
  ResendConfirmationCodeCommand,
  RevokeTokenCommand,
  SignUpCommand,
  TooManyFailedAttemptsException,
  TooManyRequestsException,
  UsernameExistsException,
  UserNotConfirmedException,
  UserNotFoundException,
} from '@aws-sdk/client-cognito-identity-provider';
import { ErrorCode } from '@blog/contracts';
import { AppError, ServiceUnavailableError } from '@blog/http';
import type { Logger } from '@blog/observability';
import { createProtectedDependency } from '@blog/resilience';
import type {
  ConfirmInput,
  LoginInput,
  RegisterInput,
  ResendCodeInput,
} from './auth.schemas.ts';
import { createSecretHash } from './secret-hash.ts';
import type { Session } from '../session/session.schema.ts';
import { readIdToken } from './id-token.ts';

// The only file that knows Cognito's error names. Everything else sees our own errors, or nothing.
//
// Why "nothing"? Some of Cognito's answers give away who is registered: "user already exists", "user
// not found", "already confirmed". Someone with a list of emails could try them one by one (user
// enumeration). So these cases end here, and the caller can't tell them apart.
//
// The file has two parts: first what Cognito's errors mean for us, then the calls themselves.

// Cognito's reasons to refuse a confirmation code. All of them become one error of ours.
const CODE_REFUSED = [
  // The code is wrong, or it is an old one: a new code cancels the one before.
  CodeMismatchException,
  // The code was right, but too much time has passed.
  ExpiredCodeException,
  // No account has this email.
  UserNotFoundException,
  // The account is already confirmed.
  NotAuthorizedException,
  // Too many wrong codes, or too many requests, for this account. Only an account that exists can
  // reach these limits, so a different answer would show that it does.
  TooManyFailedAttemptsException,
  LimitExceededException,
];

// Cognito's reasons to refuse a login. All of them become one error of ours, too.
const LOGIN_REFUSED = [
  // The user has not typed in the code from the email yet.
  UserNotConfirmedException,
  // An admin has reset the password in Cognito, so the user must choose a new one first.
  PasswordResetRequiredException,
  // The password is wrong.
  NotAuthorizedException,
  // No account has this email.
  UserNotFoundException,
];

/** Is Cognito in trouble? `false` means that it works and just said no. */
// The circuit breaker counts only outages. If a wrong code counted too, ten people who mistype
// theirs could open it, and nobody could register for 30 seconds, although Cognito is fine.
function isOutage(error: unknown): boolean {
  // Every error that Cognito itself sends is a `CognitoIdentityProviderServiceException`. Anything
  // else means that we got no proper answer: connection refused, or no answer in time. The error of
  // an open circuit breaker is not one either, so it counts as an outage as well.
  if (!(error instanceof CognitoIdentityProviderServiceException)) {
    return true;
  }

  // Cognito is overloaded. Checked by name, because AWS calls this one the caller's mistake, and the
  // check below would miss it. Not to be confused with our own `TooManyRequestsError`, which is for
  // a visitor who sends us too much.
  if (error instanceof TooManyRequestsException) {
    return true;
  }

  // `$fault` says whose mistake it was, in the SDK's view: `client` (ours) or `server` (Cognito's).
  if (error.$fault === 'server') {
    return true;
  }

  return false;
}

/** `true` if Cognito refused the call because our `COGNITO_CLIENT_SECRET` is wrong. */
// Cognito sends a `NotAuthorizedException` in two very different cases:
// 1. The account is already confirmed. That is normal.
// 2. The client secret in our config is wrong. That is our mistake, and then every call fails.
// The error's name is the same, so only its message can tell them apart. In case 2 it says "Unable
// to verify secret hash for client ...".
//
// What would go wrong without this check? With a wrong secret in our config, a user would type the
// right code and read "Wrong or expired code". They would try again, with no chance to succeed, and
// we would not know, because a wrong code is never reported to us. With the check, the user gets a
// 500, and the error is in our log and in Sentry.
function isWrongClientSecret(error: unknown): boolean {
  return (
    error instanceof NotAuthorizedException &&
    /secret hash/i.test(error.message)
  );
}

// The next four functions decide what a failed call means for the user, one function per call.
// Returning means "treat it as a success", so the user notices nothing. Throwing means that the user
// gets an error.

/** After a failed `register`. */
function handleRegisterError(error: unknown, logger: Logger): void {
  // The email is taken. No error, so the answer is the same as for a new account. The log line has
  // no email in it: emails are personal data.
  if (error instanceof UsernameExistsException) {
    logger.info('Registration refused, email already registered');
    return;
  }

  // The account exists now, only the email with the code failed. The user can ask for a new code,
  // so this is not an error for them. Two errors mean this:
  // - `CodeDeliveryFailureException`: the email could not be sent.
  // - `LimitExceededException`: Cognito may only send a limited number of emails, and that limit is
  //   reached. The AWS docs for `SignUp` say that the account is created anyway.
  //
  // What would go wrong if we threw the second one? While the limit lasts, a new email would get a
  // 500, but a taken email still the normal 202 (the check above). So anyone could find out who is
  // registered.
  if (
    error instanceof CodeDeliveryFailureException ||
    error instanceof LimitExceededException
  ) {
    logger.warn(
      { err: error },
      'User registered, but the code email could not be sent',
    );
    return;
  }

  // Everything else is unexpected and must be seen. `InvalidPasswordException`, for example, means
  // that our password rules and those of the user pool are no longer the same.
  throw error;
}

/** After a failed `confirm`. Always throws, which is what the return type `never` says. */
// If Cognito refuses the code, the error is always `AUTH_CODE_INVALID`, whatever the reason: wrong
// code, old code, no such account, already confirmed. Otherwise someone could send any code with
// Ann's email and learn from the error whether she has an account.
function handleConfirmError(error: unknown): never {
  // Our client secret is wrong, so the user's code has nothing to do with this error. Throw it on,
  // and it becomes a 500 that we find out about.
  //
  // This check must come before the next one. A wrong secret is a `NotAuthorizedException`, and
  // `CODE_REFUSED` contains that class too (for "already confirmed"). The other way round, the user
  // would read "Wrong or expired code", and we would never hear about our mistake.
  if (isWrongClientSecret(error)) {
    throw error;
  }

  if (CODE_REFUSED.some((type) => error instanceof type)) {
    throw new AppError({
      status: 400,
      code: ErrorCode.AUTH_CODE_INVALID,
      cause: error,
    });
  }

  // Two kinds of errors are left: our 503 from `callCognito`, which must reach the user as it is,
  // and errors we don't expect, such as a user pool that doesn't exist. Those become a 500, so we
  // find out about them.
  throw error;
}

/** After a failed `login`. Always throws. */
// If Cognito refuses the login, the error is always `AUTH_CREDENTIALS_INVALID`, whatever the reason.
// With "no such account" for one email and "wrong password" for another, anyone could find out who
// is registered.
//
// The price: a user who never confirmed their email doesn't learn that this is the reason. That is
// why the error's title names both: "Wrong email or password, or email not confirmed".
function handleLoginError(error: unknown, logger: Logger): never {
  // First, for the same reason as in `handleConfirmError`: a wrong client secret and a wrong
  // password are both a `NotAuthorizedException`. The other way round, every user would read "wrong
  // password", and we would never hear about our mistake.
  if (isWrongClientSecret(error)) {
    throw error;
  }

  if (LOGIN_REFUSED.some((type) => error instanceof type)) {
    // The user doesn't see the real reason, but the log does. Many of these lines in a short time
    // can mean that someone is guessing passwords.
    logger.info({ err: error }, 'Login refused');

    throw new AppError({
      status: 401,
      code: ErrorCode.AUTH_CREDENTIALS_INVALID,
      cause: error,
    });
  }

  // The same two kinds as in `handleConfirmError`: our 503, and errors we don't expect.
  throw error;
}

/** After a failed `resendCode`. */
function handleResendCodeError(error: unknown, logger: Logger): void {
  // First, for the same reason as in `handleConfirmError`.
  if (isWrongClientSecret(error)) {
    throw error;
  }

  // No account has this email, or it is already confirmed. For "already confirmed", Floci sends
  // `NotAuthorizedException`. The real Cognito may send `InvalidParameterException`, which we can
  // only check on AWS (M16).
  if (
    error instanceof UserNotFoundException ||
    error instanceof NotAuthorizedException ||
    error instanceof InvalidParameterException
  ) {
    logger.info(
      { err: error },
      'No new code sent, no account is waiting for one',
    );
    return;
  }

  // The account exists, but no email went out. An error here would show that it exists. `warn`,
  // because this user is really waiting for a code.
  if (
    error instanceof LimitExceededException ||
    error instanceof CodeDeliveryFailureException
  ) {
    logger.warn({ err: error }, 'The new code could not be sent');
    return;
  }

  // The same two kinds as in `handleConfirmError`: our 503, and errors we don't expect.
  throw error;
}

/** The connection to Cognito. Create it once, at startup. */
// The client keeps its network connections open between calls, so the next call is faster. Whoever
// creates the client should also close them, with `client.destroy()`. That is `main.ts`, when the
// gateway stops. `createCognito` below only borrows the client, so its `shutdown()` does not close
// it.
export function createCognitoClient({
  region,
  endpoint,
}: {
  region: string;
  /** Floci's address locally. `undefined` on real AWS: the SDK finds the address by the region. */
  endpoint?: string;
}): CognitoIdentityProviderClient {
  return new CognitoIdentityProviderClient({
    // The SDK would send a failed call up to 3 times by itself. Only `libs/resilience` decides about
    // retries, or the two would multiply.
    maxAttempts: 1,
    region,
    endpoint,
  });
}

/** Our calls to Cognito, with a time limit and a circuit breaker. Create it once, at startup. */
export function createCognito({
  client,
  clientId,
  clientSecret,
  logger,
}: {
  client: CognitoIdentityProviderClient;
  clientId: string;
  clientSecret: string;
  logger: Logger;
}) {
  // Created here, and not in each call: all calls share one circuit breaker. A new one per call
  // would start empty every time and never open.
  const protection = createProtectedDependency({
    name: 'cognito',
    logger,
    isFailure: isOutage,
    // Never repeat a call by ourselves. Say the code was right, but Cognito's answer got lost: the
    // second try would hear "already confirmed", and the user would read "wrong code".
    isRetryable: () => false,
    // Longer than our usual 1 s, because Cognito also hands over an email during the call. If we
    // stopped too early, the user would see an error although the account was created.
    attemptTimeoutMs: 5_000,
    // With only one try, the limit for one try and the limit for all tries are the same.
    deadlineMs: 5_000,
  });

  /** Runs one call to Cognito. An outage becomes our 503; every other error comes out unchanged. */
  async function callCognito<T>(
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    try {
      return await protection.execute(work);
    } catch (error: unknown) {
      if (isOutage(error)) {
        // Without this, the user would get a 500, which means "a bug on our side". `cause` keeps the
        // real reason for the log.
        throw new ServiceUnavailableError(ErrorCode.AUTH_UNAVAILABLE, {
          cause: error,
        });
      }

      // Not an outage: Cognito answered, for example "wrong code" or "email taken". What that means
      // depends on the call, so the code around each call below decides.
      throw error;
    }
  }

  /** Which app is calling, and for which user: `register`, `confirm` and `resendCode` send this. */
  // `login` and `revokeToken` can't use it, because Cognito wants other fields there.
  function identify(email: string) {
    return {
      ClientId: clientId,
      SecretHash: createSecretHash({ username: email, clientId, clientSecret }),
      Username: email,
    };
  }

  return {
    /** Creates the account, and Cognito emails a code. Also resolves if the email is taken. */
    async register(input: RegisterInput): Promise<void> {
      try {
        await callCognito((signal) =>
          client.send(
            new SignUpCommand({
              ...identify(input.email),
              Password: input.password,
              UserAttributes: [
                { Name: 'given_name', Value: input.givenName },
                { Name: 'family_name', Value: input.familyName },
              ],
            }),
            // Without the signal, the 5 s limit would only stop our waiting, not the call itself.
            { abortSignal: signal },
          ),
        );
      } catch (error: unknown) {
        handleRegisterError(error, logger);
      }
    },

    /** Sends the user's code to Cognito. If it is right, the account is confirmed. */
    async confirm(input: ConfirmInput): Promise<void> {
      try {
        await callCognito((signal) =>
          client.send(
            new ConfirmSignUpCommand({
              ...identify(input.email),
              ConfirmationCode: input.confirmationCode,
            }),
            { abortSignal: signal },
          ),
        );
      } catch (error: unknown) {
        handleConfirmError(error);
      }
    },

    /** Emails a new code. Also resolves if there is no account that waits for one. */
    async resendCode(input: ResendCodeInput): Promise<void> {
      try {
        await callCognito((signal) =>
          client.send(
            new ResendConfirmationCodeCommand(identify(input.email)),
            { abortSignal: signal },
          ),
        );
      } catch (error: unknown) {
        handleResendCodeError(error, logger);
      }
    },

    /** Checks the email and the password. Returns the user and their tokens, for the new session. */
    async login(
      input: LoginInput,
    ): Promise<Omit<Session, 'csrfToken' | 'createdAt' | 'rememberMe'>> {
      try {
        const authCommandResponse = await callCognito((signal) =>
          client.send(
            new InitiateAuthCommand({
              ClientId: clientId,
              // We send the password itself, over HTTPS, and Cognito compares it.
              AuthFlow: 'USER_PASSWORD_AUTH',
              AuthParameters: {
                USERNAME: input.email,
                PASSWORD: input.password,
                SECRET_HASH: createSecretHash({
                  username: input.email,
                  clientId,
                  clientSecret,
                }),
              },
            }),
            { abortSignal: signal },
          ),
        );

        const result = authCommandResponse.AuthenticationResult;

        // Cognito can answer without an error and still send no tokens: when it wants one more step
        // from the user, such as a second factor. Our user pool has no such step, so this would mean
        // that someone changed its settings. It becomes a 500, so we find out.
        if (
          result?.AccessToken === undefined ||
          result.IdToken === undefined ||
          result.RefreshToken === undefined
        ) {
          throw new Error('Cognito accepted the login but sent no tokens');
        }

        return {
          ...readIdToken(result.IdToken),
          accessToken: result.AccessToken,
          refreshToken: result.RefreshToken,
        };
      } catch (error: unknown) {
        handleLoginError(error, logger);
      }
    },

    /** Cancels a refresh token at logout, so nobody can get new tokens with it. Never throws. */
    // Why never? Our session is already deleted when this runs, so the user is logged out. An error
    // would tell them the opposite.
    //
    // The price: if the call fails, the token stays valid at Cognito until it expires. The risk is
    // small. Our only copy was in the deleted session, and using it also needs our client secret.
    async revokeToken(refreshToken: string): Promise<void> {
      try {
        await callCognito((signal) =>
          client.send(
            new RevokeTokenCommand({
              ClientId: clientId,
              // The secret itself. Only this call wants it; the others want a hash made with it.
              ClientSecret: clientSecret,
              Token: refreshToken,
            }),
            { abortSignal: signal },
          ),
        );
      } catch (error: unknown) {
        logger.warn(
          { err: error },
          'Refresh token could not be cancelled at logout',
        );
      }
    },

    /** Stops the circuit breaker's timer. Every later call is refused. */
    shutdown(): void {
      protection.shutdown();
    },
  };
}

/** What `createCognito` returns. */
export type Cognito = ReturnType<typeof createCognito>;
