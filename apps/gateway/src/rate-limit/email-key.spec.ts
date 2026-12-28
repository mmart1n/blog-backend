import type { Request } from 'express';
import { emailKey } from './email-key.ts';

/**
 * A request with only a body, the one part `emailKey` reads. The cast says "treat this as a full
 * Express request", so the tests need no app and no HTTP.
 */
function requestWithBody(body: unknown) {
  return { body } as Request;
}

describe('emailKey', () => {
  it('returns the SHA-256 hash of the email, as 64 hex characters', () => {
    const key = emailKey(requestWithBody({ email: 'ann@example.com' }));

    // The full expected value, not one computed here with `createHash`: that would repeat the code
    // under test, mistakes included. To get it yourself:
    // `printf 'ann@example.com' | shasum -a 256`.
    expect(key).toBe(
      '71d4f55f72fa128dfb468a1a3901507c804b74316488744d769d7f4b16696476',
    );
  });

  it('gives the same key for every spelling of one email', () => {
    const clean = emailKey(requestWithBody({ email: 'ann@example.com' }));
    const messy = emailKey(requestWithBody({ email: ' Ann@Example.com ' }));

    // Fails if the email from the body is hashed instead of the cleaned one. An attacker would then
    // get 5 more password guesses for every mix of capital letters.
    expect(messy).toBe(clean);
  });

  it('gives different emails different keys', () => {
    const ann = emailKey(requestWithBody({ email: 'ann@example.com' }));
    const bob = emailKey(requestWithBody({ email: 'bob@example.com' }));

    // With one key for everyone, five wrong passwords for Ann would lock Bob out as well.
    expect(bob).not.toBe(ann);
  });

  it('ignores the other fields in the body', () => {
    const emailOnly = emailKey(requestWithBody({ email: 'ann@example.com' }));
    const withPassword = emailKey(
      requestWithBody({ email: 'ann@example.com', password: 'guess-1' }),
    );

    // If the password were part of the key, every new guess would start a new count, and the limit
    // would never be reached.
    expect(withPassword).toBe(emailOnly);
  });

  it.each([
    { body: undefined, reason: 'no JSON body' },
    { body: null, reason: 'the body is null' },
    { body: 'ann@example.com', reason: 'the body is a text' },
    { body: {}, reason: 'no email field' },
    { body: { email: '' }, reason: 'an empty email' },
    { body: { email: 'hello' }, reason: 'not an email' },
    { body: { email: ['ann@example.com'] }, reason: 'a list, not a text' },
  ])('returns undefined when there is no valid email: $reason', ({ body }) => {
    // `undefined` tells the limiter "nothing to count by". It must not throw either: the limiter
    // would take the error for a Redis outage, and answer a bad request with 503 instead of 400.
    expect(emailKey(requestWithBody(body))).toBeUndefined();
  });
});
