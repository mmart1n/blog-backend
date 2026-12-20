import { z } from 'zod';
import {
  cursorMetaSchema,
  cursorQuerySchema,
  cursorResponseSchema,
} from './cursor.ts';
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from './page.ts';

// Query values always arrive as strings, so the fixtures are strings too: that is what the schema
// really receives from Express.
const queryInput = { cursor: '1', limit: '50' } as const;

// A middle slice: there is more to load, and this is where to continue.
const meta = {
  nextCursor: 'eyJpZCI6IjIifQ',
  hasMore: true,
} as const;

const itemSchema = z.object({ id: z.string() });

describe('cursorQuerySchema', () => {
  // The first request carries no cursor: start from the beginning, with the default limit.
  it('has no cursor and the default limit when the query is empty', () => {
    expect(cursorQuerySchema.parse({})).toEqual({
      limit: DEFAULT_PAGE_SIZE,
    });
  });

  // The cursor passes through untouched (it is decoded elsewhere); only `limit` is a number.
  it('keeps the cursor and turns the limit into a number', () => {
    expect(cursorQuerySchema.parse(queryInput)).toEqual({
      cursor: '1',
      limit: 50,
    });
  });

  // `?cursor=` (empty) is a broken request, not "start from the beginning": that is no cursor at all.
  it('rejects an empty cursor', () => {
    const result = cursorQuerySchema.safeParse({
      ...queryInput,
      cursor: '',
    });

    expect(result.success).toBe(false);
  });

  // `limit` shares the page size rules; the full set of bound checks lives in `page.spec.ts`.
  it('rejects a limit above the maximum', () => {
    const result = cursorQuerySchema.safeParse({
      ...queryInput,
      limit: String(MAX_PAGE_SIZE + 1),
    });

    expect(result.success).toBe(false);
  });

  // A typo such as `?limiit=5` must be an error, not a silent default (strict schemas, ADR 0013).
  it('rejects unknown query fields', () => {
    const result = cursorQuerySchema.safeParse({
      ...queryInput,
      limiit: '5',
    });

    expect(result.success).toBe(false);
  });
});

describe('cursorMetaSchema', () => {
  // The last slice says so explicitly: `nextCursor: null` and `hasMore: false`.
  it('accepts the last slice: a null next cursor and nothing more', () => {
    const result = cursorMetaSchema.safeParse({
      nextCursor: null,
      hasMore: false,
    });

    expect(result.success).toBe(true);
  });

  // Protects `.nullable()` from becoming `.optional()`: a missing key could just mean the server
  // forgot it, while `null` is a clear "there is no next slice" the FE can rely on.
  it('rejects a missing next cursor: the last slice sends null, not nothing', () => {
    const result = cursorMetaSchema.safeParse({ hasMore: false });

    expect(result.success).toBe(false);
  });
});

describe('cursorResponseSchema', () => {
  const responseSchema = cursorResponseSchema(itemSchema);

  // The item schema passed in is really used for `data`, and the parsed response keeps the items.
  it('accepts a response whose items match the item schema', () => {
    const response = { data: [{ id: '1' }], meta };

    expect(responseSchema.parse(response)).toEqual(response);
  });

  it('rejects a response with an item that does not match', () => {
    const result = responseSchema.safeParse({ data: [{ id: 1 }], meta });

    expect(result.success).toBe(false);
  });
});
