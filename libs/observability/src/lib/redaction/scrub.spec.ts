import { CENSOR, scrubSecrets } from './scrub.ts';

// These tests protect ADR 0006, "Secrets in logs and errors": no password, token or code may
// reach a log line or an error report, however deep it sits in the logged object.
describe('scrubSecrets', () => {
  it('hides secret fields at any depth and inside arrays', () => {
    // pino's `redact` paths reach one level down at most. This is the gap the scrubber closes.
    const input = {
      password: 'top',
      user: { profile: { settings: { password: 'deep' } } },
      sessions: [{ refreshToken: 'in-array' }, [{ idToken: 'nested-array' }]],
    };

    expect(scrubSecrets(input)).toEqual({
      password: CENSOR,
      user: { profile: { settings: { password: CENSOR } } },
      sessions: [{ refreshToken: CENSOR }, [{ idToken: CENSOR }]],
    });
  });

  it('matches field names in any case', () => {
    // Cognito's API uses capitalized names, so `Password` must be caught like `password`.
    expect(
      scrubSecrets({ Password: 'a', ACCESSTOKEN: 'b', ConfirmationCode: 'c' }),
    ).toEqual({
      Password: CENSOR,
      ACCESSTOKEN: CENSOR,
      ConfirmationCode: CENSOR,
    });
  });

  it('hides the session id and the CSRF value, but not the user id', () => {
    // Whoever reads a session id in a log could put it into a cookie and be that user. The user id
    // stays readable: it opens nothing, and without it we couldn't tell whose request failed.
    expect(
      scrubSecrets({ sessionId: 'a', csrfToken: 'b', userId: 'ann' }),
    ).toEqual({ sessionId: CENSOR, csrfToken: CENSOR, userId: 'ann' });
  });

  it('hides the whole value of a secret field, even an object', () => {
    // A secret field never gets walked into: whatever it holds is replaced as a whole.
    expect(scrubSecrets({ token: { value: 'abc', expires: 1 } })).toEqual({
      token: CENSOR,
    });
  });

  it('keeps fields that only look similar, like an error code', () => {
    // `code` is deliberately not a secret: error codes are what you need when debugging.
    const input = {
      code: 'POST_NOT_FOUND',
      tokenCount: 3,
      passwordChangedAt: 'x',
    };
    expect(scrubSecrets(input)).toEqual(input);
  });

  it('does not change the object it was given', () => {
    // Logging a request body must not turn the real password into `[REDACTED]` before it is
    // sent on to Cognito.
    const body = { email: 'a@example.com', nested: { password: 'hunter2' } };
    scrubSecrets(body);
    expect(body.nested.password).toBe('hunter2');
  });

  it('passes errors and other class instances through untouched', () => {
    // pino's own serializers need the real Error (for message, stack and code), and a Date or
    // Buffer copied field by field would turn into a broken plain object.
    const error = new Error('boom');
    const date = new Date(0);
    const result = scrubSecrets({ err: error, at: date });
    expect(result.err).toBe(error);
    expect(result.at).toBe(date);
  });

  it('stops on circular objects instead of looping forever', () => {
    const node: Record<string, unknown> = { password: 'x' };
    node['self'] = node;
    expect(scrubSecrets(node)).toEqual({
      password: CENSOR,
      self: '[Circular]',
    });
  });

  it('scrubs the same object twice when it appears side by side', () => {
    // Appearing twice is not a circle, so the second copy must be scrubbed, not marked circular.
    const user = { password: 'x' };
    expect(scrubSecrets({ before: user, after: user })).toEqual({
      before: { password: CENSOR },
      after: { password: CENSOR },
    });
  });

  it('replaces values nested too deep instead of keeping them unscrubbed', () => {
    let deep: Record<string, unknown> = { password: 'too-deep' };
    for (let level = 0; level < 20; level++) {
      deep = { next: deep };
    }
    expect(JSON.stringify(scrubSecrets(deep))).not.toContain('too-deep');
  });

  it('returns values that are not objects as they are', () => {
    expect(scrubSecrets('text')).toBe('text');
    expect(scrubSecrets(42)).toBe(42);
    expect(scrubSecrets(null)).toBeNull();
  });
});
