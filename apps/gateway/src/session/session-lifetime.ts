// A session has two time limits:
// - Idle: it ends if nobody uses it for a while. Every request starts this time again.
// - Absolute: it ends 365 days after the login, however often it is used. Without this limit, someone
//   with a stolen session id could keep it alive forever with one request a day.

/** The longest a session can live, in seconds. */
// 365 days, because Cognito's refresh token lives that long too. Without a valid one we can't get new
// access tokens, so a longer session would be useless.
// In seconds, because Redis counts an expiry in seconds. With milliseconds, a year would become a
// thousand years.
export const ABSOLUTE_SESSION_DURATION_S = 365 * 24 * 3_600;

// The calculation below uses milliseconds, like `Date.now()`.
const ABSOLUTE_SESSION_DURATION_MS = ABSOLUTE_SESSION_DURATION_S * 1_000;

// Why doesn't everyone get the 30 days? Say Ann logs in on a library computer and forgets to log out.
// With 24 hours, she is logged out if nobody uses the page until the next evening. With 30 days,
// someone could open the page weeks later and still be Ann. So the 30 days are only for people who
// tick "remember me", which they should do on their own device.
const IDLE_WITHOUT_REMEMBER_ME_MS = 24 * 3_600_000;
export const IDLE_WITH_REMEMBER_ME_MS = 30 * 24 * 3_600_000;

/** The expiry to set on a session now, in seconds. */
// Used in two moments: at the login, when the session is created, and on every later request, when its
// idle time starts again. TTL means "time to live": after that many seconds, Redis deletes the
// session by itself.
export function calculateSessionTtlSeconds(
  createdAt: number,
  rememberMe: boolean,
  // Tests pass their own time here, so they don't have to wait 365 days.
  currentTime = Date.now(),
): number {
  const idleDuration = rememberMe
    ? IDLE_WITH_REMEMBER_ME_MS
    : IDLE_WITHOUT_REMEMBER_ME_MS;

  // At the login, this is the full 365 days. Later it gets smaller.
  const absoluteRemaining =
    ABSOLUTE_SESSION_DURATION_MS - (currentTime - createdAt);

  // The limit that comes first wins. Example with "remember me": 100 days after the login, the idle
  // limit comes first (30 days). 360 days after it, only 5 days are left, so the result is 5 days.
  const remainingMs = Math.min(idleDuration, absoluteRemaining);

  // Redis only takes whole seconds. Rounded down, so a session never lives past its last day.
  // `Math.max`: for a session that is already too old, the result is 0 and not a negative number.
  return Math.max(0, Math.floor(remainingMs / 1_000));
}
