import { parseSetCookie } from 'cookie';
import express from 'express';
import request, { type Response } from 'supertest';
import {
  clearSessionCookies,
  readSessionCookies,
  setSessionCookies,
} from './session-cookies.ts';

// These tests send real requests to a small app, so they check the headers that a browser would get.
// Whether a browser then follows the rules (`HttpOnly`, `__Host-`) can't be tested here.

const VALUES = { sessionId: 'session-id-1', csrfToken: 'csrf-1' };

function buildApp() {
  const app = express();
  app.post('/set', (req, res) => {
    setSessionCookies(res, VALUES, req.query['rememberMe'] === 'yes');
    res.end();
  });
  app.post('/clear', (_req, res) => {
    clearSessionCookies(res);
    res.end();
  });
  app.get('/read', (req, res) => {
    res.json(readSessionCookies(req));
  });
  return app;
}

/** The cookies that an answer sets, each as an object with its name, value and attributes. */
function readSetCookies(res: Response) {
  // Each cookie has its own `Set-Cookie` header, so this is a list, although the types say `string`.
  const headers = res.headers['set-cookie'] as unknown as string[];
  // Copied into a plain object, because `toEqual` is easier to read with one.
  return headers.map((header) => ({ ...parseSetCookie(header) }));
}

describe('setSessionCookies', () => {
  it('sets two cookies that end with the browser, without "remember me"', async () => {
    const res = await request(buildApp()).post('/set');

    // `toEqual` checks that nothing else is there:
    // - no `maxAge` and no `expires`, or the cookies would survive closing the browser
    // - no `domain`, or the browser would refuse a `__Host-` cookie
    // - no `httpOnly` on the second one, or Angular could not read it
    expect(readSetCookies(res)).toEqual([
      {
        name: '__Host-sid',
        value: 'session-id-1',
        path: '/',
        secure: true,
        sameSite: 'lax',
        httpOnly: true,
      },
      {
        name: '__Host-csrf',
        value: 'csrf-1',
        path: '/',
        secure: true,
        sameSite: 'lax',
      },
    ]);
  });

  it('keeps both cookies for 30 days with "remember me"', async () => {
    const res = await request(buildApp()).post('/set?rememberMe=yes');

    // In seconds. Express takes milliseconds, so a mix-up would show here. Both must have the same
    // time: with only one of the two cookies left, the session counts as invalid.
    const thirtyDays = 30 * 24 * 60 * 60;
    expect(readSetCookies(res)).toMatchObject([
      { name: '__Host-sid', maxAge: thirtyDays },
      { name: '__Host-csrf', maxAge: thirtyDays },
    ]);
  });
});

describe('clearSessionCookies', () => {
  it('sends both cookies again, empty and expired', async () => {
    const res = await request(buildApp()).post('/clear');

    // `secure` and `path` must be there. Without them, the browser refuses the answer because of the
    // `__Host-` name, and the old cookies stay.
    const cleared = {
      value: '',
      expires: new Date(0),
      path: '/',
      secure: true,
      sameSite: 'lax',
    };
    expect(readSetCookies(res)).toEqual([
      { name: '__Host-sid', ...cleared },
      { name: '__Host-csrf', ...cleared },
    ]);
  });
});

describe('readSessionCookies', () => {
  it('finds our two cookies among others', async () => {
    const res = await request(buildApp())
      .get('/read')
      .set('Cookie', 'theme=dark; __Host-sid=session-id-1; __Host-csrf=csrf-1');

    expect(res.body).toEqual(VALUES);
  });

  it.each([
    { cookie: '__Host-sid=session-id-1', found: { sessionId: 'session-id-1' } },
    { cookie: '__Host-csrf=csrf-1', found: { csrfToken: 'csrf-1' } },
    // Without the prefix, a hacked subdomain could have set them. They are not ours.
    { cookie: 'sid=session-id-1; csrf=csrf-1', found: {} },
    { cookie: 'not a cookie', found: {} },
  ])('returns only what is there for "$cookie"', async ({ cookie, found }) => {
    const res = await request(buildApp()).get('/read').set('Cookie', cookie);

    // JSON leaves out fields that are `undefined`, so a missing cookie is a missing field here.
    expect(res.body).toEqual(found);
  });

  it('returns nothing for a request without cookies', async () => {
    const res = await request(buildApp()).get('/read');

    // The first visit of everyone. It must not end in an error.
    expect(res.status).toBe(200);
    expect(res.body).toEqual({});
  });
});
