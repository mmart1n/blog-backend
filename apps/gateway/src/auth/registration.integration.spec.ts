import {
  InitiateAuthCommand,
  type CognitoIdentityProviderClient,
} from '@aws-sdk/client-cognito-identity-provider';
import type { Express } from 'express';
import { MemoryStore } from 'express-rate-limit';
import request from 'supertest';
import type { StartedTestContainer } from 'testcontainers';
import {
  flociEndpoint,
  latestEmailCode,
  startFloci,
  TEST_COGNITO,
} from '@blog/integration-test-helpers';
import { captureLogger } from '@blog/observability/testing';
import { createApp } from '../app.ts';
import { createCognito, createCognitoClient, type Cognito } from './cognito.ts';
import { createSecretHash } from './secret-hash.ts';

// Registration from the first request to the confirmed account: the whole gateway, a real Cognito
// (Floci) and the code from the real email. The unit tests use a fake Cognito that answers what we
// think it answers. These show that it really does.
//
// Needs Docker: run with `npm run test:integration`.

const TEST_ORIGIN = 'https://localhost';
const PASSWORD = 'Correct-horse-9';
const OTHER_PASSWORD = 'Another-horse-9';

describe('registration', () => {
  let floci: StartedTestContainer;
  let client: CognitoIdentityProviderClient;
  let cognito: Cognito;
  let app: Express;
  let userCount = 0;

  // One container for all tests, because starting it takes a few seconds.
  beforeAll(async () => {
    floci = await startFloci();
    // Made the same way as in `main.ts`, so without AWS credentials: these calls don't need any.
    client = createCognitoClient({
      region: TEST_COGNITO.region,
      endpoint: flociEndpoint(floci),
    });
    cognito = createCognito({
      client,
      clientId: TEST_COGNITO.clientId,
      clientSecret: TEST_COGNITO.clientSecret,
      logger: captureLogger().logger,
    });
  });

  // A new app for each test, so each one starts with empty counts. All requests come from the same
  // IP address, and the auth limits (5 or 3 requests) would soon block the later tests.
  beforeEach(() => {
    app = createApp({
      logger: captureLogger().logger,
      cognito,
      // `createApp` needs it, but registering creates no session, so these do nothing. `create` would
      // have to return cookie values, so it fails instead of making them up.
      sessionStore: {
        create: () => Promise.reject(new Error('Not used in these tests')),
        find: () => Promise.resolve(undefined),
        touch: () => Promise.resolve(false),
        delete: () => Promise.resolve(undefined),
        deleteAllForUser: () => Promise.resolve(),
      },
      allowedOrigins: [TEST_ORIGIN],
      corsOrigins: [],
      rateLimitStore: () => new MemoryStore(),
      rateLimitDefaultPerMinute: 1000,
    });
  });

  // `?.`: if Floci did not start, a second error here would hide the real one.
  afterAll(async () => {
    cognito?.shutdown();
    client?.destroy();
    await floci?.stop();
  });

  /** An address that no other test uses, because all tests share one user pool. */
  function newEmail(): string {
    userCount += 1;
    return `ann-${userCount}@example.com`;
  }

  function post(path: string, body: object) {
    return request(app)
      .post(`/api/v1/auth/${path}`)
      .set('Origin', TEST_ORIGIN)
      .send(body);
  }

  function register(email: string, password = PASSWORD) {
    return post('register', {
      email,
      password,
      givenName: 'Ann',
      familyName: 'Lee',
    });
  }

  function confirm(email: string, confirmationCode: string) {
    return post('confirm', { email, confirmationCode });
  }

  /** Registers a new user and confirms the email. Returns the address and the used code. */
  async function registerAndConfirm() {
    const email = newEmail();
    await register(email).expect(202);
    const code = await latestEmailCode(floci, email);
    await confirm(email, code).expect(204);
    return { email, code };
  }

  /** Logs in at Cognito directly. Our own login route hides why a login was refused. */
  function login(email: string, password: string) {
    return client.send(
      new InitiateAuthCommand({
        ClientId: TEST_COGNITO.clientId,
        AuthFlow: 'USER_PASSWORD_AUTH',
        AuthParameters: {
          USERNAME: email,
          PASSWORD: password,
          SECRET_HASH: createSecretHash({
            username: email,
            clientId: TEST_COGNITO.clientId,
            clientSecret: TEST_COGNITO.clientSecret,
          }),
        },
      }),
    );
  }

  it('creates an account that can log in once the emailed code is confirmed', async () => {
    const email = newEmail();

    await register(email).expect(202);
    // Not yet: the account exists, but nobody has shown that the email address is theirs.
    await expect(login(email, PASSWORD)).rejects.toMatchObject({
      name: 'UserNotConfirmedException',
    });

    await confirm(email, await latestEmailCode(floci, email)).expect(204);

    const { AuthenticationResult } = await login(email, PASSWORD);
    expect(AuthenticationResult?.AccessToken).toBeDefined();
  });

  it('accepts only the newest code after a resend', async () => {
    const email = newEmail();
    await register(email).expect(202);
    const firstCode = await latestEmailCode(floci, email);

    await post('resend-code', { email }).expect(202);
    const secondCode = await latestEmailCode(floci, email);

    // If no second email was sent, both codes would be the same, and this line says so.
    expect(secondCode).not.toBe(firstCode);
    const refused = await confirm(email, firstCode);
    expect(refused.status).toBe(400);
    expect(refused.body.code).toBe('AUTH_CODE_INVALID');
    await confirm(email, secondCode).expect(204);
  });

  // The tests below try to find out who has an account (user enumeration). Whatever they send, the
  // answer must be the same for an email that is registered and one that is not.

  it('answers the same for a taken email, and leaves that account alone', async () => {
    const { email, code } = await registerAndConfirm();

    const forNew = await register(newEmail());
    const forTaken = await register(email, OTHER_PASSWORD);

    expect(forTaken.status).toBe(forNew.status);
    expect(forTaken.text).toBe(forNew.text);
    // Ann got no new code, and her password is still the one she chose. Otherwise anyone could take
    // over her account by registering her email again.
    expect(await latestEmailCode(floci, email)).toBe(code);
    await expect(login(email, OTHER_PASSWORD)).rejects.toMatchObject({
      name: 'NotAuthorizedException',
    });
    const { AuthenticationResult } = await login(email, PASSWORD);
    expect(AuthenticationResult?.AccessToken).toBeDefined();
  });

  it('answers a resend the same, whether or not somebody waits for a code', async () => {
    const waiting = newEmail();
    await register(waiting).expect(202);
    const { email: confirmed } = await registerAndConfirm();

    const answers = [];
    for (const email of [waiting, confirmed, 'nobody@example.com']) {
      const res = await post('resend-code', { email });
      answers.push({ status: res.status, text: res.text });
    }

    const sameAnswer = { status: 202, text: '' };
    expect(answers).toEqual([sameAnswer, sameAnswer, sameAnswer]);
  });

  it('refuses a code the same way, whatever the reason', async () => {
    const waiting = newEmail();
    await register(waiting).expect(202);
    const realCode = await latestEmailCode(floci, waiting);
    // Any code but the real one, which could by chance be `000000`.
    const wrongCode = realCode === '000000' ? '111111' : '000000';
    const { email: confirmed, code: usedCode } = await registerAndConfirm();

    const wrong = await confirm(waiting, wrongCode);
    const alreadyConfirmed = await confirm(confirmed, usedCode);
    const unknown = await confirm('nobody@example.com', wrongCode);

    expect(wrong.status).toBe(400);
    expect(wrong.body.code).toBe('AUTH_CODE_INVALID');
    // The whole body is compared, because a different text would give the answer away just as well.
    // Only `instance` may differ: it is the id of the request.
    const sameAnswer = { ...wrong.body, instance: expect.any(String) };
    expect(alreadyConfirmed.status).toBe(400);
    expect(alreadyConfirmed.body).toEqual(sameAnswer);
    expect(unknown.status).toBe(400);
    expect(unknown.body).toEqual(sameAnswer);
  });
});
