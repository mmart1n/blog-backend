/*
 * Deep scrubber: hides secret fields at any depth of an object (ADR 0006, "Secrets in logs and
 * errors").
 *
 * Why it exists next to pino's `redact` option: `redact` only matches exact paths. `*.password`
 * reaches exactly one level down, so `{ a: { b: { password } } }` or `{ items: [{ password }] }`
 * would be logged in plain text. This function walks the whole object instead, so a secret is
 * hidden wherever it sits:
 *
 *   scrubSecrets({ user: { profile: { Password: 'hunter2' } }, items: [{ token: 'abc' }] })
 *   returns      { user: { profile: { Password: '[REDACTED]' } }, items: [{ token: '[REDACTED]' }] }
 *
 * The logger runs it on every log call. Sentry will reuse it (M4) to clean error reports before
 * they leave the process, so both follow the same list of secrets.
 */

/** What a hidden value is replaced with, also used by the logger's `redact` option. */
export const CENSOR = '[REDACTED]';

/**
 * Field names that hold a secret, wherever they appear. Matching ignores upper and lower case, so
 * `password` also catches `Password` and `PASSWORD`. That matters because Cognito's own API uses
 * capitalized names (`Password`, `ConfirmationCode`, `AccessToken`).
 */
export const SECRET_FIELDS = [
  'password',
  'newPassword', // change password
  'previousPassword', // change password, Cognito's name for the old one
  'token',
  // Cognito tokens. Whoever holds one can call the API as that user until it expires.
  'accessToken',
  'refreshToken',
  'idToken',
  // Email confirmation and password reset codes. Whoever has a reset code can set a new password
  // and take over the account. Request bodies (M5) must use this name, like Cognito does.
  // Deliberately not a plain `code`: errors carry a `code` too (`ECONNREFUSED`, our own
  // `POST_NOT_FOUND`), and hiding those would make every error log useless for debugging.
  'confirmationCode',
  // Raw cookie and authorization values, in case they end up in a plain object rather than in
  // the request headers (which the logger's `redact` paths cover).
  'cookie',
  'authorization',
  // The value of the session cookie. Whoever has it is logged in as that user, without a password.
  'sessionId',
  // The value that a write request must repeat in its `X-CSRF-Token` header. Useless without the
  // session id, but it belongs to a login, so it has no place in a log either.
  'csrfToken',
];

// Lower-cased once, so each check is a quick lookup instead of comparing against every name.
const SECRET_KEYS = new Set(SECRET_FIELDS.map((field) => field.toLowerCase()));

/**
 * How many levels deep the scrubber goes. Real log objects are a few levels deep. Anything deeper
 * is almost certainly a mistake (a whole library object logged by accident), and walking it would
 * slow down every log call. Deeper values are replaced, not kept: keeping them unscrubbed could
 * leak exactly the secret this function exists to hide.
 */
const MAX_DEPTH = 10;

/**
 * Returns a copy of `value` with every secret field replaced by {@link CENSOR}.
 *
 * It never changes the object it is given. If it did, logging a request body would also change
 * the body the rest of the code is still using (the password would turn into `[REDACTED]` before
 * it reached Cognito).
 */
export function scrubSecrets<T>(value: T): T {
  // The cast is needed because the copy is built field by field and TypeScript cannot follow
  // that. The shape is the same as the input, only some values became the censor string.
  return scrub(value, 0, new WeakSet()) as T;
}

/**
 * `seen` holds the objects already visited on the current path, to stop on circular objects.
 * Example: `const a = {}; a.self = a;`. Walking `a` would visit `a.self`, which is `a` again,
 * forever, until the process crashes with a stack overflow.
 *
 * Why a set: the question asked for every object is "have I been here already?". A set answers
 * that instantly, however many objects it holds. An array would have to be searched one by one.
 * Sets compare objects by identity (is it the very same object in memory), not by content, which
 * is exactly right: two different users that both look like `{ name: 'Ann' }` are not a circle.
 *
 * Why a `WeakSet` rather than a normal `Set`: a WeakSet holds its objects "weakly", meaning it
 * does not stop the garbage collector from freeing them. A normal Set keeps every object it holds
 * alive for as long as the Set itself is alive. Here that difference is small, because the set
 * lives for one call and every object is removed again on the way back up (see `seen.delete`).
 * WeakSet is still the right default: it is the standard tool for "remember these objects
 * without owning them", it only accepts objects (a string could never be a circle anyway), and if
 * this set were ever kept around longer, for example cached between calls, it could not quietly
 * keep every logged object in memory (a memory leak).
 */
function scrub(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  // Strings, numbers, booleans, null and undefined hold no fields, so there is nothing to hide.
  if (value === null || typeof value !== 'object') {
    return value;
  }

  // Only plain data is walked: arrays and objects written as `{ ... }`. Everything else is passed
  // through untouched:
  // - `Error` objects: pino's error serializer still needs the real Error to write its message,
  //   stack and code.
  // - Node's request and response objects (from request logging): they hold sockets and hundreds
  //   of internal fields. Copying them would be slow, and would break pino's request serializer,
  //   which expects the real object. Their headers are covered by the logger's `redact` paths.
  // - Dates, Buffers, Maps and other class instances: copying them field by field would turn them
  //   into broken plain objects.
  if (!Array.isArray(value) && !isPlainObject(value)) {
    return value;
  }

  if (seen.has(value)) {
    return '[Circular]';
  }
  if (depth >= MAX_DEPTH) {
    return '[Too deep]';
  }

  seen.add(value);
  let copy: unknown;
  if (Array.isArray(value)) {
    copy = value.map((item) => scrub(item, depth + 1, seen));
  } else {
    const result: Record<string, unknown> = {};
    for (const [key, field] of Object.entries(value)) {
      result[key] = SECRET_KEYS.has(key.toLowerCase())
        ? CENSOR
        : scrub(field, depth + 1, seen);
    }
    copy = result;
  }
  // Removed again on the way back up: the same object may appear twice side by side, for example
  // `{ before: user, after: user }`. That is not a circle, and both copies should be scrubbed
  // normally instead of the second one becoming `[Circular]`.
  seen.delete(value);
  return copy;
}

/** True for objects written as `{ ... }` (or made with `Object.create(null)`), false for class instances. */
function isPlainObject(value: object): value is Record<string, unknown> {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
