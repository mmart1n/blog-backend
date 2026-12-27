import express from 'express';
import request from 'supertest';
import { z } from 'zod';
import { cursorQuerySchema, DEFAULT_PAGE_SIZE } from '@blog/contracts';
import { errorHandler } from '../errors/error-handler.ts';
import { parseRequest } from '../validation/parse-request.ts';
import { cursorSchema, encodeCursor } from './cursor.ts';

const commentCursor = z.strictObject({ id: z.string() });
const commentCursorSchema = cursorSchema(commentCursor);

describe('cursorSchema', () => {
  // The round trip: what we hand out as `nextCursor` must come back as the same value.
  it('decodes a cursor made by encodeCursor back into its value', () => {
    const cursor = { id: 'c4' };

    expect(commentCursorSchema.parse(encodeCursor(cursor))).toEqual(cursor);
  });

  // The cursor comes from the client, so anything can arrive: garbage that is not JSON, a
  // tampered object, or JSON that is not an object at all. All of them must fail, none may crash.

  it.each([
    { name: 'not base64url JSON', cursor: 'hello!!' },
    {
      name: 'JSON with the wrong shape',
      cursor: encodeCursor({ role: 'admin' }),
    },
    { name: 'valid JSON that is not an object', cursor: encodeCursor(42) },
  ])('rejects a cursor that is $name', ({ cursor }) => {
    const result = commentCursorSchema.safeParse(cursor);

    expect(result.success).toBe(false);
  });

  // Keeps the cursor opaque. Passing on the inner issues would give two (`role` unknown, `id`
  // missing) with deeper paths, telling the client what our cursors contain.
  it('reports one issue on the cursor itself, without the inner details', () => {
    const result = commentCursorSchema.safeParse(
      encodeCursor({ role: 'admin' }),
    );

    expect(result.error?.issues).toEqual([
      expect.objectContaining({ code: 'custom', path: [] }),
    ]);
  });
});

describe('a cursor in a request', () => {
  const app = express();
  app.get('/comments', (req, res) => {
    res.json(
      parseRequest(req, {
        query: cursorQuerySchema.extend({
          cursor: commentCursorSchema.optional(),
        }),
      }),
    );
  });
  app.use(errorHandler());

  // A controller gets the decoded, checked object, never the encoded string, and the default
  // `limit` is filled in.
  it('hands the controller the decoded cursor', async () => {
    const response = await request(app)
      .get('/comments')
      .query({ cursor: encodeCursor({ id: 'c4' }) });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      query: { cursor: { id: 'c4' }, limit: DEFAULT_PAGE_SIZE },
    });
  });

  // The whole trip from `ctx.addIssue` to the response: the same 400 as any other bad field.
  it('answers a tampered cursor with a 400 at #/cursor in the query', async () => {
    const response = await request(app)
      .get('/comments')
      .query({ cursor: encodeCursor({ role: 'admin' }) });

    expect(response.status).toBe(400);
    expect(response.body.errors).toEqual([
      {
        in: 'query',
        pointer: '#/cursor',
        code: 'custom',
        detail: 'Invalid input',
      },
    ]);
  });
});
