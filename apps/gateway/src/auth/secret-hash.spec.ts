import { createSecretHash } from './secret-hash.ts';

describe('createSecretHash', () => {
  it('gives the hash that Cognito expects', () => {
    const hash = createSecretHash({
      username: 'ann@example.com',
      clientId: 'test-client',
      clientSecret: 'test-secret',
    });

    // A fixed value, calculated with another tool, so it doesn't depend on our code:
    //   printf 'ann@example.comtest-client' | openssl dgst -sha256 -hmac 'test-secret' -binary | base64
    // Calculating it here with `createHmac` would repeat the code under test, mistakes included.
    //
    // This is the only test that finds a wrong hash on register and confirm. The integration tests
    // can't, because our local Cognito (Floci) accepts any hash there. The real one does not.
    expect(hash).toBe('b5JEY1oRrMzbFRlrpOAY7em6eBqoImOF9OLPqmDHQX0=');
  });
});
