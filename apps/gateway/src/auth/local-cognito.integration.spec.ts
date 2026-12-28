import { createHmac } from 'node:crypto';
import {
  ChangePasswordCommand,
  CognitoIdentityProviderClient,
  ConfirmSignUpCommand,
  ForgotPasswordCommand,
  GlobalSignOutCommand,
  InitiateAuthCommand,
  SignUpCommand,
  type AuthenticationResultType,
} from '@aws-sdk/client-cognito-identity-provider';
import type { StartedTestContainer } from 'testcontainers';
import {
  flociEndpoint,
  latestEmailCode,
  startFloci,
  TEST_COGNITO,
} from '@blog/integration-test-helpers';

// How our local Cognito (Floci, set up by docker/floci/ready.d/01-cognito.sh) behaves. No code of
// ours is tested here. The auth code relies on these answers, so if a new Floci version or a change
// in that script gives different ones, these tests say so first, and say which one changed.
//
// Some tests show a gap that the gateway has to close itself. Their names say so. If one of them
// starts to fail, that may be good news: Floci may have closed the gap.
//
// Needs Docker: run with `npm run test:integration`.

const PASSWORD = 'Password1!';
const WRONG_PASSWORD = 'Wrong-password1!';

/**
 * The proof that a call comes from an app that knows the client secret. Cognito makes the same hash
 * and compares.
 */
function secretHash(username: string): string {
  return createHmac('sha256', TEST_COGNITO.clientSecret)
    .update(username + TEST_COGNITO.clientId)
    .digest('base64');
}

/** The facts inside a token. Only reads them: the signature is not checked here. */
function readClaims(token: string | undefined): Record<string, unknown> {
  const payload = token?.split('.').at(1) ?? '';
  return JSON.parse(Buffer.from(payload, 'base64url').toString());
}

describe('local Cognito', () => {
  let floci: StartedTestContainer;
  let cognito: CognitoIdentityProviderClient;
  let userCount = 0;

  // One container for all tests, because starting it takes a few seconds.
  beforeAll(async () => {
    floci = await startFloci();
    cognito = new CognitoIdentityProviderClient({
      region: TEST_COGNITO.region,
      endpoint: flociEndpoint(floci),
      // Floci accepts any credentials, but the AWS SDK refuses to send a call without some.
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
    });
  });

  afterAll(async () => {
    cognito?.destroy();
    await floci?.stop();
  });

  /** Registers a new user, without confirming the email. Returns the email address. */
  async function register(): Promise<string> {
    // A new address each time, so the tests share one user pool without sharing users.
    userCount += 1;
    const email = `ann-${userCount}@example.com`;
    await cognito.send(
      new SignUpCommand({
        ClientId: TEST_COGNITO.clientId,
        SecretHash: secretHash(email),
        Username: email,
        Password: PASSWORD,
        UserAttributes: [
          { Name: 'given_name', Value: 'Ann' },
          { Name: 'family_name', Value: 'Lee' },
        ],
      }),
    );
    return email;
  }

  /** Registers a new user and confirms the email with the code from the mailbox. */
  async function registerAndConfirm(): Promise<string> {
    const email = await register();
    await cognito.send(
      new ConfirmSignUpCommand({
        ClientId: TEST_COGNITO.clientId,
        SecretHash: secretHash(email),
        Username: email,
        ConfirmationCode: await latestEmailCode(floci, email),
      }),
    );
    return email;
  }

  async function login(
    email: string,
    password: string,
  ): Promise<AuthenticationResultType | undefined> {
    const { AuthenticationResult } = await cognito.send(
      new InitiateAuthCommand({
        ClientId: TEST_COGNITO.clientId,
        AuthFlow: 'USER_PASSWORD_AUTH',
        AuthParameters: {
          USERNAME: email,
          PASSWORD: password,
          SECRET_HASH: secretHash(email),
        },
      }),
    );
    return AuthenticationResult;
  }

  /** Asks for a new access token, as the gateway will do when the old one is about to expire. */
  async function refresh(
    tokens: AuthenticationResultType | undefined,
  ): Promise<AuthenticationResultType | undefined> {
    // The hash is made with the user's id here, not the email. Floci accepts both, but AWS wants the
    // real username, and in our pool that is the id.
    const username = String(readClaims(tokens?.AccessToken)['username']);
    const { AuthenticationResult } = await cognito.send(
      new InitiateAuthCommand({
        ClientId: TEST_COGNITO.clientId,
        AuthFlow: 'REFRESH_TOKEN_AUTH',
        AuthParameters: {
          REFRESH_TOKEN: tokens?.RefreshToken ?? '',
          SECRET_HASH: secretHash(username),
        },
      }),
    );
    return AuthenticationResult;
  }

  describe('register and log in', () => {
    it('logs in a user who confirmed the emailed code', async () => {
      const email = await registerAndConfirm();

      const tokens = await login(email, PASSWORD);

      // The refresh token is not a JWT we can read, so it only has to be there.
      expect(tokens?.RefreshToken).toBeDefined();
      // The names are in the ID token. The gateway gives them to the FE, which shows the initials.
      expect(readClaims(tokens?.IdToken)).toMatchObject({
        token_use: 'id',
        email,
        given_name: 'Ann',
        family_name: 'Lee',
      });
      // The access token is for calling APIs, and has no email.
      const accessClaims = readClaims(tokens?.AccessToken);
      expect(accessClaims).toMatchObject({
        token_use: 'access',
        client_id: TEST_COGNITO.clientId,
      });
      expect(accessClaims).not.toHaveProperty('email');
    });

    it("puts the admin group into the admin's access token", async () => {
      const tokens = await login(
        TEST_COGNITO.adminEmail,
        TEST_COGNITO.adminPassword,
      );

      // This is how the gateway will know who is an admin.
      expect(readClaims(tokens?.AccessToken)).toMatchObject({
        'cognito:groups': ['admin'],
      });
    });

    it('refuses a login before the email is confirmed', async () => {
      const email = await register();

      await expect(login(email, PASSWORD)).rejects.toMatchObject({
        name: 'UserNotConfirmedException',
      });
    });
  });

  describe('client secret', () => {
    // Without these refusals, anyone who knows the client id could guess passwords at Cognito
    // directly, around the gateway's rate limits.
    it.each<{ case: string; hash: Record<string, string>; error: string }>([
      {
        case: 'no SECRET_HASH',
        hash: {},
        error: 'InvalidParameterException',
      },
      {
        case: 'a wrong SECRET_HASH',
        hash: { SECRET_HASH: 'wrong' },
        error: 'NotAuthorizedException',
      },
    ])('refuses a login with $case', async ({ hash, error }) => {
      // The email and password are right, so only the hash can be the reason for the refusal.
      const attempt = cognito.send(
        new InitiateAuthCommand({
          ClientId: TEST_COGNITO.clientId,
          AuthFlow: 'USER_PASSWORD_AUTH',
          AuthParameters: {
            USERNAME: TEST_COGNITO.adminEmail,
            PASSWORD: TEST_COGNITO.adminPassword,
            ...hash,
          },
        }),
      );

      await expect(attempt).rejects.toMatchObject({ name: error });
    });
  });

  describe('who has an account', () => {
    it('gives the same login error for a wrong password and an unknown email', async () => {
      const email = await registerAndConfirm();
      // The message is compared too: a different text would give the answer away just as well.
      const sameError = {
        name: 'NotAuthorizedException',
        message: 'Incorrect username or password.',
      };

      await expect(login(email, WRONG_PASSWORD)).rejects.toMatchObject(
        sameError,
      );
      await expect(login('nobody@example.com', PASSWORD)).rejects.toMatchObject(
        sameError,
      );
    });

    it('reveals an unconfirmed account even with a wrong password (gap)', async () => {
      const email = await register();

      // An unknown email gets `NotAuthorizedException`, so this answer tells an attacker that the
      // address is registered. The gateway must not pass the difference on.
      await expect(login(email, WRONG_PASSWORD)).rejects.toMatchObject({
        name: 'UserNotConfirmedException',
      });
    });

    it('reveals an unknown email on forgot password (gap)', async () => {
      const email = 'nobody@example.com';

      // For a known address this call succeeds and sends a code. The gateway must answer "if the
      // address has an account, we sent a code" in both cases.
      await expect(
        cognito.send(
          new ForgotPasswordCommand({
            ClientId: TEST_COGNITO.clientId,
            SecretHash: secretHash(email),
            Username: email,
          }),
        ),
      ).rejects.toMatchObject({ name: 'UserNotFoundException' });
    });
  });

  describe('ending logins', () => {
    it('keeps other logins working after a password change (gap)', async () => {
      // Two logins of the same user, like a laptop and a phone.
      const email = await registerAndConfirm();
      const laptop = await login(email, PASSWORD);
      const phone = await login(email, PASSWORD);

      await cognito.send(
        new ChangePasswordCommand({
          AccessToken: laptop?.AccessToken,
          PreviousPassword: PASSWORD,
          ProposedPassword: 'New-password1!',
        }),
      );

      // The phone still gets new tokens, although it logged in with the old password. If the phone
      // is a thief's, the password change did not stop them. So the gateway has to end the user's
      // sessions itself.
      const refreshed = await refresh(phone);
      expect(refreshed?.AccessToken).toBeDefined();
    });

    it('cancels every refresh token with GlobalSignOut', async () => {
      const email = await registerAndConfirm();
      const laptop = await login(email, PASSWORD);
      const phone = await login(email, PASSWORD);

      await cognito.send(
        new GlobalSignOutCommand({ AccessToken: laptop?.AccessToken }),
      );

      // Both: the login that asked for it, and the one that knew nothing about it.
      await expect(refresh(laptop)).rejects.toMatchObject({
        name: 'NotAuthorizedException',
      });
      await expect(refresh(phone)).rejects.toMatchObject({
        name: 'NotAuthorizedException',
      });
    });
  });
});
