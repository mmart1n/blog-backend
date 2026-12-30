import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

// Why encrypt a session? It contains the user's Cognito tokens, and whoever has an access token can
// act as that user until it expires. Someone who can read Redis, or a backup of it, sees only
// unreadable text. They would also need our key, which is never stored in Redis.
//
// Not a hash, like for the session id: a hash can't be turned back, and we need the tokens again.

// The name of the algorithm has three parts:
// - AES (Advanced Encryption Standard) is the encryption itself. Alone, it encrypts exactly 16 bytes,
//   for example `{"userId":"3f1c9`.
// - 256 is the length of the key in bits, which is 32 bytes.
// - GCM (Galois/Counter Mode) is the "mode": the rule for using AES on a longer text. We need one,
//   because we encrypt the whole session as JSON, and that is several thousand bytes. GCM uses AES
//   again and again until the whole text is encrypted. It also calculates a seal over the result. If
//   somebody changes the encrypted text in Redis, the seal no longer fits, and decrypting fails.
//
// Older modes, such as CBC, have no seal. A changed text would be decrypted to something wrong, and
// we would not notice.
const ALGORITHM = 'aes-256-gcm';

// All three in bytes.
const KEY_LENGTH = 32;
// The IV (initialization vector) is a random value, new for every encryption. Because of it, the same
// text looks different each time. It is not secret.
const IV_LENGTH = 12;
// The auth tag is the seal. If one byte of the text or of the IV was changed, it no longer fits.
const AUTH_TAG_LENGTH = 16;

/** Encrypts and decrypts sessions with this key. Create it once, at startup. */
export function createSessionEncryption(key: Buffer) {
  // Checked here and not in `encrypt`, so a wrong key stops the gateway at startup. Otherwise we would
  // only find out when the first user can't log in.
  if (key.byteLength !== KEY_LENGTH) {
    throw new Error('The session encryption key must be 32 bytes long');
  }

  /** Returns the encrypted text. The same `context` is needed to decrypt it. */
  function encrypt(text: string, context: string): string {
    // Never use an IV twice with the same key: that would break GCM, and someone who sees both
    // results could learn about the texts and fake a seal.
    const iv = randomBytes(IV_LENGTH);

    const cipher = createCipheriv(ALGORITHM, key, iv, {
      authTagLength: AUTH_TAG_LENGTH,
    });

    // The context is not stored, but it is part of the seal. We pass the hash of the session id, so
    // the result only works for that one session. Without it, someone who can write to Redis could
    // copy the admin's encrypted session over their own. The seal would still fit, and they would be
    // the admin.
    cipher.setAAD(Buffer.from(context));

    // Encrypting takes two calls:
    // - `update` takes the text and returns it encrypted. `utf8` says how to turn the letters into
    //   bytes first, because encryption works on bytes.
    // - `final` says "that was all the text". It finishes the seal and returns what is still left.
    //   With GCM nothing is left, so it returns an empty Buffer, but without this call there is no
    //   seal.
    // Both return a `Buffer`, and `Buffer.concat` joins them into one. The two calls are separate so
    // that a big file can be encrypted piece by piece, with one `update` for each piece. Our text is
    // small, so one is enough.
    const encrypted = Buffer.concat([
      cipher.update(text, 'utf8'),
      cipher.final(),
    ]);

    // Only exists after `final()`, because the seal covers the whole text.
    const tag = cipher.getAuthTag();

    // `decrypt` needs all three parts, but Redis stores one value. So we join them:
    //
    //   byte:  0      12      28               end
    //          |  iv  |  tag  |  encrypted text  |
    //
    // `base64` writes the bytes as normal text, which is easy to store.
    return Buffer.concat([iv, tag, encrypted]).toString('base64');
  }

  /** Returns the original text. Throws if the value was changed, or the key or context is wrong. */
  function decrypt(encryptedVal: string, context: string): string {
    const bytes = Buffer.from(encryptedVal, 'base64');

    // Too short to contain an IV and a whole tag, so it can't be one of ours.
    if (bytes.length < IV_LENGTH + AUTH_TAG_LENGTH) {
      throw new Error('Invalid encrypted payload');
    }

    // Cut it at the places where `encrypt` joined it.
    const iv = bytes.subarray(0, IV_LENGTH);
    const tag = bytes.subarray(IV_LENGTH, IV_LENGTH + AUTH_TAG_LENGTH);
    const encrypted = bytes.subarray(IV_LENGTH + AUTH_TAG_LENGTH);

    // `authTagLength`: accept only a tag of the full 16 bytes. A shorter one is easier to fake.
    const decipher = createDecipheriv(ALGORITHM, key, iv, {
      authTagLength: AUTH_TAG_LENGTH,
    });
    // The context must be the same text as in `encrypt`: the hash of this session's id. If the value
    // was copied here from another session, the hash is different, and the seal doesn't fit.
    decipher.setAAD(Buffer.from(context));
    // The seal that `encrypt` made. Here we only hand it over. `final` below calculates the seal again
    // from the key, the IV, the context and the encrypted text, and compares the two.
    decipher.setAuthTag(tag);

    // First join the bytes, then turn them into text. A letter such as `я` is two bytes long. If each
    // piece became text on its own, a letter could be cut in half.
    return Buffer.concat([
      // Decrypts the bytes and returns them. At this point nobody has checked them yet, so they must
      // not be used before the next line has succeeded.
      decipher.update(encrypted),
      // Checks the seal. If it doesn't fit, this throws, and `decrypt` returns nothing. If it fits,
      // it returns an empty Buffer, because `update` has already returned the whole text.
      //
      // We don't catch the error here, because this function can't know what to do about it. The
      // session store can: it catches the error and treats the session as missing, so the user logs
      // in again.
      decipher.final(),
    ]).toString('utf8');
  }

  return {
    encrypt,
    decrypt,
  };
}

/** What `createSessionEncryption` returns. */
export type SessionEncryption = ReturnType<typeof createSessionEncryption>;
