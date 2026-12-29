import { createHash, randomBytes } from 'node:crypto';

/** A new random value that nobody can guess. Used for the session id and for the CSRF value. */
export function createRandomValue(): string {
  // Whoever knows a session id is logged in as that user, so it must be impossible to guess. 32 bytes
  // have so many possible values that trying them all would take longer than the universe is old.
  // Not `Math.random()`: someone who sees a few of its results can calculate the next ones.
  //
  // `base64url` writes the bytes as 43 characters: letters, digits, `-` and `_`. All of them are
  // allowed in a cookie. Without an encoding, `toString()` would read the bytes as text. Most random
  // bytes are not valid text, and Node would replace those with `�`, so part of the randomness would
  // be lost.
  return randomBytes(32).toString('base64url');
}

/** The form of a session id that we store in Redis. */
export function hashSessionId(sessionId: string): string {
  // The browser has the id, Redis only has its hash. On each request we hash the id from the cookie
  // and look for that hash. Redis keys show up in debugging tools and backups. Someone who sees a
  // hash there can't turn it back into the id, so they can't put it into a cookie and be that user.
  //
  // Passwords need a slow hash such as bcrypt, because people choose passwords that can be guessed. A
  // random id can't be guessed, so a fast hash is safe here. A slow one would only delay every
  // request.
  return createHash('sha256').update(sessionId).digest('hex');
}
