import type { CookieOptions, Request, Response } from 'express';
import { parseCookie } from 'cookie';
import { IDLE_WITH_REMEMBER_ME_MS } from './session-lifetime.ts';

// The only file that knows our two cookies:
// - `__Host-sid` has the session id. It says who the user is, so JavaScript can't read it.
// - `__Host-csrf` has the CSRF value. Angular reads it and repeats it in a header on every write.
//   Another website can make the browser send our cookies, but it can't read them. So it can't send
//   that header, and we refuse its request.
//
// `__Host-` is more than a name. The browser accepts such a cookie only with `Secure`, with `Path=/`
// and without a `Domain`. Without the prefix, a hacked `old-shop.example.com` could set a cookie for
// all of `example.com`, and so give Ann a session id that the attacker knows.
const SID_COOKIE_NAME = '__Host-sid';
const CSRF_COOKIE_NAME = '__Host-csrf';

// For setting and for clearing, see `clearSessionCookies`.
const SHARED_COOKIE_OPTIONS: CookieOptions = {
  // Only sent over HTTPS, so nobody on the same Wi-Fi can read it.
  secure: true,
  // Not sent with a POST that comes from another website. `strict` would also leave the cookies out
  // when Ann clicks a link to our blog in an email, and she would look logged out.
  sameSite: 'lax',
  path: '/',
};

/** Gives the browser the two cookies of a session. */
export function setSessionCookies(
  res: Response,
  { sessionId, csrfToken }: { sessionId: string; csrfToken: string },
  rememberMe: boolean,
): void {
  const options: CookieOptions = {
    ...SHARED_COOKIE_OPTIONS,
    // With "remember me", the cookies live as long as the session. Without it there is no `maxAge`,
    // and the browser deletes them when it is closed.
    //
    // The limit: many browsers can reopen the last tabs after a restart, and then they bring such
    // cookies back too. So closing the browser is not a safe logout. The session itself still ends
    // after 24 hours without use.
    maxAge: rememberMe ? IDLE_WITH_REMEMBER_ME_MS : undefined,
  };

  // `httpOnly` hides a cookie from JavaScript. If a foreign script ever runs on our page (XSS), it
  // can't steal the session id.
  res.cookie(SID_COOKIE_NAME, sessionId, { ...options, httpOnly: true });
  // This one must be readable, that is its whole purpose. Alone it is useless to a thief.
  res.cookie(CSRF_COOKIE_NAME, csrfToken, { ...options, httpOnly: false });
}

/** Tells the browser to delete both cookies. */
// HTTP has no "delete cookie". Express sends each cookie again, empty and with an expiry date in the
// past, and the browser throws it away.
//
// Why is the name not enough? Because for the browser this is a new cookie like any other, so the
// rules for `__Host-` count here too. With only the name, `Secure` would be missing. The browser would
// refuse the new cookie and keep the old one, and we would get no error.
export function clearSessionCookies(res: Response): void {
  res.clearCookie(SID_COOKIE_NAME, SHARED_COOKIE_OPTIONS);
  res.clearCookie(CSRF_COOKIE_NAME, SHARED_COOKIE_OPTIONS);
}

/** The values of our two cookies. `undefined` for a cookie that the browser did not send. */
// Anyone can write anything into a cookie. These values prove nothing until the session store has
// found a session for them.
export function readSessionCookies(req: Request): {
  sessionId: string | undefined;
  csrfToken: string | undefined;
} {
  // The browser sends all cookies as one text, and `parseCookie` turns it into an object:
  // `'__Host-sid=abc; __Host-csrf=xyz'` becomes `{ '__Host-sid': 'abc', '__Host-csrf': 'xyz' }`.
  // Without any cookies there is no header, for example on the first visit. Then the object is empty.
  const cookies = parseCookie(req.headers.cookie ?? '');

  return {
    sessionId: cookies[SID_COOKIE_NAME],
    csrfToken: cookies[CSRF_COOKIE_NAME],
  };
}
