import express from 'express';
import request from 'supertest';
import { z } from 'zod';
import { errorHandler } from '../errors/error-handler.ts';
import { parseRequest } from './parse-request.ts';
import { validationText } from './validation-texts.ts';

const schemas = {
  params: z.strictObject({ id: z.uuid() }),
  query: z.strictObject({ page: z.coerce.number().int().min(1) }),
  body: z.strictObject({ title: z.string().min(3), tags: z.array(z.string()) }),
};

// Two rules for one field: the first with zod's text, the second with one of ours.
const passwordSchema = z.strictObject({
  password: z.string().min(3).regex(/[0-9]/, validationText('password.digit')),
});

// A request that passes every schema. Tests start from these and break one thing at a time:
// `{ ...validBody, title: 'x' }`, or a different id in the URL.
const validId = '0199a8f2-7c41-7e3a-9b1d-4f6e2a8c5d10';
const validBody = { title: 'Hello', tags: ['news'] };

// A real Express app, wired like a service: the JSON body parser first (it fills `req.body`),
// then the route, then the error handler, which turns a ValidationError into the 400 response.
// On success the route answers with what `parseRequest` returned, so a test can check the parsed
// (and coerced) values in `response.body`. No state, so one app serves every test.
const app = express();
app.use(express.json());
app.post('/items/:id', (req, res) => {
  res.json(parseRequest(req, schemas));
});
app.post('/passwords', (req, res) => {
  res.json(parseRequest(req, { body: passwordSchema }));
});
app.use(errorHandler());

// How to send one request, for reference:
//
//   const response = await request(app)
//     .post(`/items/${validId}?page=2`)
//     .set('Accept-Language', 'bg')      // only for the language test
//     .send({ ...validBody, title: 'x' }); // an invalid title; `.send(validBody)` for a valid
//                                          // request, no `.send(...)` at all for no body
//
//   response.status        → 200 or 400
//   response.body          → the parsed request on 200, the problem on 400
//   response.body.errors   → the list of ValidationIssue entries on 400

// What a 400 from these tests carries; only the fields the assertions read.
interface ValidationProblem {
  code: string;
  errors: { in: string; pointer: string; code: string; detail: string }[];
}

describe('parseRequest', () => {
  // The happy path: every part comes back parsed, and `page`, which is the string '2' in the URL,
  // is the number 2. Without `z.coerce`, the schema would reject the string and answer 400.
  it('returns the parsed values, with query numbers coerced from strings', async () => {
    const response = await request(app)
      .post(`/items/${validId}?page=2`)
      .send(validBody);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      params: { id: validId },
      query: { page: 2 },
      body: validBody,
    });
  });

  // Every part is checked before answering, so the client learns about all its mistakes at once
  // instead of fixing them one round trip at a time.
  it('reports every wrong part in one answer', async () => {
    const response = await request(app)
      .post('/items/not-a-uuid?page=0')
      .send({ ...validBody, title: 'x' });
    const problem = response.body as ValidationProblem;

    expect(response.status).toBe(400);
    expect(problem.code).toBe('VALIDATION_FAILED');
    expect(problem.errors.map((issue) => issue.in).sort()).toEqual([
      'body',
      'params',
      'query',
    ]);
  });

  // The pointer must lead to the field itself, so the FE can show the message under the right
  // input, down to the item of a list.
  it('points at the exact field, including inside arrays', async () => {
    const response = await request(app)
      .post(`/items/${validId}?page=1`)
      .send({ ...validBody, tags: ['news', 42] });
    const problem = response.body as ValidationProblem;

    expect(problem.errors).toEqual([
      expect.objectContaining({
        in: 'body',
        pointer: '#/tags/1',
        code: 'invalid_type',
      }),
    ]);
  });

  // Mass assignment: a client adding `role` or `authorId` must be refused, and told about each
  // field separately (zod reports them as one issue; parseRequest splits it).
  it('reports each unknown field as its own entry', async () => {
    const response = await request(app)
      .post(`/items/${validId}?page=1`)
      .send({ ...validBody, role: 'admin', authorId: 'someone-else' });
    const problem = response.body as ValidationProblem;

    expect(response.status).toBe(400);
    expect(problem.errors).toEqual([
      expect.objectContaining({ pointer: '#/role', code: 'unrecognized_keys' }),
      expect.objectContaining({
        pointer: '#/authorId',
        code: 'unrecognized_keys',
      }),
    ]);
  });

  // RFC 6901: `/` separates levels, so inside a name it is `~1`, and `~` is `~0`. Without it,
  // `a/b` would read as field `b` inside field `a`.
  it('escapes / and ~ in field names, as JSON Pointer requires', async () => {
    const response = await request(app)
      .post(`/items/${validId}?page=1`)
      .send({ ...validBody, 'a/b': 1, 'c~d': 2 });
    const problem = response.body as ValidationProblem;

    expect(problem.errors.map((issue) => issue.pointer)).toEqual([
      '#/a~1b',
      '#/c~0d',
    ]);
  });

  // With no body, `req.body` is undefined and the whole part is wrong, so the pointer is the
  // root `#` rather than a field.
  it('reports a missing body at the root pointer #', async () => {
    const response = await request(app).post(`/items/${validId}?page=1`);
    const problem = response.body as ValidationProblem;

    expect(response.status).toBe(400);
    expect(problem.errors).toEqual([
      expect.objectContaining({
        in: 'body',
        pointer: '#',
        code: 'invalid_type',
      }),
    ]);
  });

  // zod's own Bulgarian messages, chosen per request from Accept-Language. A plain string, not
  // read from zod, so a change in the wording or a wrong locale shows up here.
  it('writes the messages in the language the client asked for', async () => {
    const response = await request(app)
      .post(`/items/${validId}?page=1`)
      .set('Accept-Language', 'bg')
      .send({ ...validBody, title: 'x' });
    const problem = response.body as ValidationProblem;

    expect(problem.errors).toEqual([
      expect.objectContaining({
        pointer: '#/title',
        detail: 'Твърде малко: очаква се string да съдържа >=3 символа',
      }),
    ]);
  });

  // `x` breaks both rules of the schema. One names a text of ours, the other leaves it to zod, so
  // the answer must contain one of each, both in the language of the request. If the key were not
  // replaced, the user would read "password.digit".
  // `code` stays zod's: having our own text must not change what the FE can check for.
  it.each([
    {
      language: 'en',
      zodText: 'Too small: expected string to have >=3 characters',
      ourText: 'Add a digit',
    },
    {
      language: 'bg',
      zodText: 'Твърде малко: очаква се string да съдържа >=3 символа',
      ourText: 'Добавете цифра',
    },
  ])(
    'uses our own text where the schema names one ($language)',
    async ({ language, zodText, ourText }) => {
      const response = await request(app)
        .post('/passwords')
        .set('Accept-Language', language)
        .send({ password: 'x' });
      const problem = response.body as ValidationProblem;

      expect(problem.errors).toEqual([
        {
          in: 'body',
          pointer: '#/password',
          code: 'too_small',
          detail: zodText,
        },
        {
          in: 'body',
          pointer: '#/password',
          code: 'invalid_format',
          detail: ourText,
        },
      ]);
    },
  );
});
