import { z } from 'zod';

// Page pagination: the client asks for page N, the server answers with that slice of the list
// plus the totals. Used for posts, where readers expect page numbers ("page 3 of 7") and the list
// changes rarely. Comments use cursors instead (`cursor.ts`), because they change all the time.

/** Items per page when the client does not ask for a size. */
export const DEFAULT_PAGE_SIZE = 20;

/**
 * The largest page a client may ask for. Without a cap, `?pageSize=1000000` would make the database
 * load and the server serialize the whole table in one request: an easy way to slow everyone down.
 */
export const MAX_PAGE_SIZE = 100;

/** What a client may send in the query string, for example `?page=2&pageSize=50`. */
export const pageQuerySchema = z.strictObject({
  // `coerce` because query values always arrive as strings: `?page=2` gives `"2"`, and this turns
  // it into the number 2 before the checks run. `"abc"` becomes `NaN` and fails the check.
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_PAGE_SIZE)
    .default(DEFAULT_PAGE_SIZE),
});

export type PageQuery = z.infer<typeof pageQuerySchema>;

/** The `meta` block of a page response: where this page is and how many there are. */
export const pageMetaSchema = z.object({
  // No `coerce` here: the server builds this block itself, so the values are already numbers.
  // A string would mean a bug in our code, and the schema should catch it in tests, not hide it.
  page: z.number().int().min(1),
  pageSize: z.number().int().min(1),
  totalItems: z.number().int().min(0),
  // 0 when the list is empty: there is no page 1 to go to.
  totalPages: z.number().int().min(0),
});

export type PageMeta = z.infer<typeof pageMetaSchema>;

/**
 * The schema of a whole page, `{ data, meta }`, for any kind of item:
 * `pageResponseSchema(postSchema)`. Used for the OpenAPI document and to check responses in tests.
 */
export function pageResponseSchema<T extends z.ZodType>(
  item: T,
): z.ZodObject<{ data: z.ZodArray<T>; meta: typeof pageMetaSchema }> {
  return z.object({ data: z.array(item), meta: pageMetaSchema });
}

/** The same shape as a plain type, for services and controllers: `Promise<Page<Post>>`. */
export type Page<T> = { data: T[]; meta: PageMeta };
