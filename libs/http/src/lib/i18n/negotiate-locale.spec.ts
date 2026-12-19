import express from 'express';
import request from 'supertest';
import { negotiateLocale } from './negotiate-locale.ts';

// A real Express app, not a fake request object: the matching happens inside Express's
// `req.acceptsLanguages()`, so only a real request tests it. The route answers with the chosen
// locale as the response body (`response.text`). The app holds no state, so one is enough.
const app = express();
app.get('/', (req, res) => {
  res.send(negotiateLocale(req));
});

describe('negotiateLocale', () => {
  it.each([
    // Exact matches.
    { header: 'bg', expected: 'bg' },
    { header: 'en', expected: 'en' },
    // A region matches its base language: browsers in Bulgaria send `bg-BG`.
    { header: 'bg-BG', expected: 'bg' },
    // The weight decides, not the position: a `split(',')[0]` parser would answer `en`.
    { header: 'en;q=0.2, bg;q=0.9', expected: 'bg' },
    // An unsupported first choice is skipped for the best one we have.
    { header: 'fr, bg;q=0.5', expected: 'bg' },
    // Nothing supported: the default.
    { header: 'fr', expected: 'en' },
    // `q=0` means "never this one", so Bulgarian must not be picked.
    { header: 'bg;q=0', expected: 'en' },
    // "Anything": the first supported locale, which is why `en` stays first in the list.
    { header: '*', expected: 'en' },
  ])(
    'answers $expected for Accept-Language "$header"',
    async ({ header, expected }) => {
      const response = await request(app)
        .get('/')
        .set('Accept-Language', header);

      expect(response.text).toBe(expected);
    },
  );

  // API clients such as curl send no Accept-Language at all; they must get the default.
  it('answers en when there is no Accept-Language header', async () => {
    const response = await request(app).get('/');

    expect(response.text).toBe('en');
  });
});
