import type { Logger } from '@blog/observability';
import type { SessionStore } from '../session/session-store.ts';
import type { Cognito } from './cognito.ts';
import type { LoginInput, UserInfoOutput } from './auth.schemas.ts';
import type { Session } from '../session/session.schema.ts';

// Login and logout have several steps in a fixed order, and that order is what this file is about.
// It knows nothing about HTTP: the controller reads and sets the cookies. Register, confirm and
// resend code are only one call to Cognito each, so their controllers call Cognito directly.

/** What the browser may know about the user. */
// The fields are listed one by one on purpose. `{ ...session }` would be shorter, but it would also
// send Cognito's tokens to the browser, and every secret that we add to the session later.
export function toUserInfo(
  session: Pick<
    Session,
    'userId' | 'email' | 'givenName' | 'familyName' | 'role'
  >,
): UserInfoOutput {
  return {
    user: {
      id: session.userId,
      email: session.email,
      givenName: session.givenName,
      familyName: session.familyName,
      role: session.role,
    },
  };
}

/** Login and logout. Create it once, at startup. */
export function createAuthService({
  cognito,
  sessionStore,
  logger,
}: {
  cognito: Cognito;
  sessionStore: SessionStore;
  logger: Logger;
}) {
  /** Checks the password and starts a session. Returns the user and the values for the cookies. */
  async function login(input: LoginInput) {
    // Throws our 401 if Cognito refuses the login, so nothing below runs with a wrong password.
    const cognitoUser = await cognito.login(input);

    // If Redis is down, this throws our 503. Cognito has already made the tokens then, and we just
    // forget them. That does no harm: nobody else has them, and the user can simply log in again.
    const { sessionId, csrfToken } = await sessionStore.create({
      ...cognitoUser,
      rememberMe: input.rememberMe,
    });

    // The user id and not the email: emails are personal data and don't belong in a log.
    logger.info({ userId: cognitoUser.userId }, 'User logged in');

    return { userInfo: toUserInfo(cognitoUser), sessionId, csrfToken };
  }

  /** Ends one session. Does nothing if it no longer exists. */
  async function logout(sessionId: string): Promise<void> {
    // Our session first, because deleting it is what really logs the user out. If Redis is down, this
    // throws our 503 and nothing has changed, so the user can try again.
    //
    // The other way round, the token could be cancelled while the session still exists. The user
    // would be half logged out: everything works until the access token expires, and then it breaks.
    const session = await sessionStore.delete(sessionId);

    // Already logged out in another tab, or expired. The user wanted to be logged out and is.
    if (session === undefined) {
      return;
    }

    // Never throws. If it fails, there is a warning in the log, and the user is logged out anyway.
    await cognito.revokeToken(session.refreshToken);
    logger.info({ userId: session.userId }, 'User logged out');
  }

  return { login, logout };
}

/** What `createAuthService` returns. */
export type AuthService = ReturnType<typeof createAuthService>;
