import { createRandomValue, hashSessionId } from './session-id.ts';

describe('createRandomValue', () => {
  it('returns 43 characters that are safe in a cookie', () => {
    // 43 characters of `base64url` are exactly 32 bytes. Fewer would mean less randomness. The
    // pattern also catches a missing encoding: the bytes read as text contain `�` and line breaks,
    // which a cookie can't hold.
    expect(createRandomValue()).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('returns a new value every time', () => {
    // Two users with the same session id would share one login. A `Set` keeps each value only once,
    // so 1,000 calls must give 1,000 entries.
    const values = new Set(Array.from({ length: 1_000 }, createRandomValue));

    expect(values.size).toBe(1_000);
  });
});

describe('hashSessionId', () => {
  it('returns the SHA-256 hash as hex', () => {
    // The official SHA-256 example for `abc`. A fixed value, because the hash is part of the Redis
    // key: if a change gave other hashes, no stored session would be found, and everyone would be
    // logged out.
    expect(hashSessionId('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });
});
