import { z } from 'zod';
import {
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  pageMetaSchema,
  pageQuerySchema,
  pageResponseSchema,
} from './page.ts';

// Query values always arrive as strings, so the fixtures are strings too: that is what the schema
// really receives from Express.
const queryInput = { page: '2', pageSize: '50' } as const;

const meta = {
  page: 1,
  pageSize: DEFAULT_PAGE_SIZE,
  totalItems: 1,
  totalPages: 1,
} as const;

const itemSchema = z.object({ id: z.string() });

describe('pageQuerySchema', () => {
  // A plain `GET /posts` with no query must still work: the controller gets real numbers, never
  // `undefined`, and does not need its own fallback.
  it('fills in page 1 and the default size when the query is empty', () => {
    expect(pageQuerySchema.parse({})).toEqual({
      page: 1,
      pageSize: DEFAULT_PAGE_SIZE,
    });
  });

  // Without `coerce`, `"2"` would fail as "expected number, received string" on every request.
  it('turns query strings into numbers', () => {
    expect(pageQuerySchema.parse(queryInput)).toEqual({
      page: 2,
      pageSize: 50,
    });
  });

  // Guards the boundary: the cap is inclusive, so the largest allowed page still works.
  it('accepts a page size of exactly the maximum', () => {
    const result = pageQuerySchema.safeParse({
      ...queryInput,
      pageSize: String(MAX_PAGE_SIZE),
    });

    expect(result.success).toBe(true);
  });

  // The cap protects the database: one request must not load the whole table.
  it('rejects a page size above the maximum', () => {
    const result = pageQuerySchema.safeParse({
      ...queryInput,
      pageSize: String(MAX_PAGE_SIZE + 1),
    });

    expect(result.success).toBe(false);
  });

  // Page 0 would become a negative offset in the query; a size of 0 would return nothing forever.
  it.each([{ page: '0' }, { pageSize: '0' }])(
    'rejects page 0 and a page size of 0: %o',
    (override) => {
      expect(
        pageQuerySchema.safeParse({ ...queryInput, ...override }).success,
      ).toBe(false);
    },
  );

  // `"abc"` turns into `NaN` and `"1.5"` into a fraction: neither is a page number.
  it.each(['1.5', 'abc'])(
    'rejects values that are not whole numbers: %s',
    (value) => {
      expect(
        pageQuerySchema.safeParse({ ...queryInput, pageSize: value }).success,
      ).toBe(false);
    },
  );

  // A typo such as `?pagee=2` must be an error, not a silent page 1 (strict schemas, ADR 0013).
  it('rejects unknown query fields', () => {
    const result = pageQuerySchema.safeParse({ ...queryInput, pagee: '2' });

    expect(result.success).toBe(false);
  });
});

describe('pageMetaSchema', () => {
  // An empty list is a normal answer, not an error: zero items means zero pages.
  it('accepts an empty list: zero items and zero pages', () => {
    const result = pageMetaSchema.safeParse({
      ...meta,
      totalItems: 0,
      totalPages: 0,
    });

    expect(result.success).toBe(true);
  });

  // The server builds `meta` itself, so a string means a bug in our code. The schema has no
  // `coerce`, so tests that check responses with it catch the bug instead of hiding it.
  it('rejects numbers sent as strings', () => {
    expect(pageMetaSchema.safeParse({ ...meta, page: '1' }).success).toBe(
      false,
    );
  });
});

describe('pageResponseSchema', () => {
  const pageSchema = pageResponseSchema(itemSchema);

  // The item schema passed in is really used for `data`, and the parsed page keeps the items.
  it('accepts a page whose items match the item schema', () => {
    const page = { data: [{ id: '1' }], meta };

    expect(pageSchema.parse(page)).toEqual(page);
  });

  it('rejects a page with an item that does not match', () => {
    const result = pageSchema.safeParse({ data: [{ id: 1 }], meta });

    expect(result.success).toBe(false);
  });
});
