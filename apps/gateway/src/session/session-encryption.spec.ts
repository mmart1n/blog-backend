import { randomBytes } from 'node:crypto';
import { createSessionEncryption } from './session-encryption.ts';

// Stands for the hash of a session id, which the store will pass as the context.
const CONTEXT = 'hash-of-ann';
// Cyrillic on purpose: its letters are two bytes long, so a mistake with bytes and letters shows.
const TEXT = JSON.stringify({ givenName: 'Ан', accessToken: 'secret-token' });

const encryption = createSessionEncryption(randomBytes(32));

describe('createSessionEncryption', () => {
  it('gives back the original text', () => {
    const encrypted = encryption.encrypt(TEXT, CONTEXT);

    expect(encryption.decrypt(encrypted, CONTEXT)).toBe(TEXT);
  });

  it('leaves nothing readable in the encrypted value', () => {
    // The value is `base64`, which anyone can turn back into bytes. So we look at the bytes: a text
    // that was only encoded, and not encrypted, would show the token there.
    const encrypted = encryption.encrypt(TEXT, CONTEXT);
    const bytes = Buffer.from(encrypted, 'base64').toString('utf8');

    expect(bytes).not.toContain('secret-token');
    expect(bytes).not.toContain('accessToken');
  });

  it('gives a different result for the same text every time', () => {
    // Protects the random IV. With the same IV twice, GCM is no longer safe.
    const first = encryption.encrypt(TEXT, CONTEXT);
    const second = encryption.encrypt(TEXT, CONTEXT);

    expect(first).not.toBe(second);
  });

  it('refuses a value that was encrypted with another key', () => {
    // This also happens when we change our key: the old sessions can't be read anymore.
    const other = createSessionEncryption(randomBytes(32));
    const encrypted = other.encrypt(TEXT, CONTEXT);

    expect(() => encryption.decrypt(encrypted, CONTEXT)).toThrow();
  });

  it('refuses a value that was copied from another session', () => {
    // The attack: Bob can write to Redis and copies the admin's session over his own. The value is
    // real, but it was made for another context.
    const encrypted = encryption.encrypt(TEXT, 'hash-of-admin');

    expect(() => encryption.decrypt(encrypted, 'hash-of-bob')).toThrow();
  });

  it.each([
    { part: 'IV', position: 0 },
    { part: 'auth tag', position: 12 },
    { part: 'encrypted text', position: 28 },
  ])('refuses a value with one changed byte in the $part', ({ position }) => {
    // Someone who can write to Redis must not be able to change a session, not even blindly. The
    // seal covers all three parts of the value.
    const bytes = Buffer.from(encryption.encrypt(TEXT, CONTEXT), 'base64');
    // Read one byte, change it, and write it back to the same place. `^ 1` flips the last bit of the
    // byte. The rule: an even number goes up by 1 (200 becomes 201), an odd number goes down by 1 (203
    // becomes 202). So the byte is always different afterwards, and always fits in one byte (0 to
    // 255). The simpler ways can fail once in a while:
    // - `+ 1` turns 255 into 256, which is too big for one byte.
    // - A fixed number, such as 0, changes nothing if the byte already was 0.
    bytes.writeUInt8(bytes.readUInt8(position) ^ 1, position);

    expect(() =>
      encryption.decrypt(bytes.toString('base64'), CONTEXT),
    ).toThrow();
  });

  it.each([
    { what: 'an empty value', value: '' },
    { what: 'a value that is too short', value: 'AAAA' },
  ])('refuses $what', ({ value }) => {
    // It can't contain an IV and a whole tag. Our own check stops it before Node tries to read them.
    expect(() => encryption.decrypt(value, CONTEXT)).toThrow(
      'Invalid encrypted payload',
    );
  });

  it.each([16, 31, 33])('refuses a key of %i bytes', (length) => {
    // Refused when it is created, which is at startup. Otherwise the mistake would only show when the
    // first user logs in.
    expect(() => createSessionEncryption(randomBytes(length))).toThrow(
      'The session encryption key must be 32 bytes long',
    );
  });
});
