import { z } from 'zod';
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from './page.ts';

// Cursor pagination: instead of "page 3", the client sends back a cursor that means "continue after
// the last item you gave me". Used for comments, which are added all the time. With page numbers,
// a new comment arriving between two requests pushes every item one place down, so page 2 repeats
// the last comment of page 1. A cursor points at an item, not a position, so nothing repeats or
// goes missing.
//
// The cursor is opaque: the FE never reads or builds one, it only passes back what it was given.
// What is inside is decided by the server (encoded and checked in `libs/http`).

/** What a client may send in the query string, for example `?cursor=eyJpZCI6...&limit=20`. */
export const cursorQuerySchema = z.strictObject({
  // Missing on the first request: start from the beginning. The schema only checks it is a
  // non-empty string; its content is decoded and checked separately, because it came from the
  // client and could have been tampered with.
  cursor: z.string().min(1).optional(),
  // The same limits as a page size, for the same reason: one request must not load everything.
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_PAGE_SIZE)
    .default(DEFAULT_PAGE_SIZE),
});

export type CursorQuery = z.infer<typeof cursorQuerySchema>;

/** The `meta` block of a cursor response: how to ask for the next slice, if there is one. */
export const cursorMetaSchema = z.object({
  // `null` on the last slice: there is nothing to continue after.
  nextCursor: z.string().nullable(),
  // Lets the FE hide its "load more" button without asking for an empty slice first.
  hasMore: z.boolean(),
});

export type CursorMeta = z.infer<typeof cursorMetaSchema>;

/**
 * The schema of a whole cursor response, `{ data, meta }`, for any kind of item:
 * `cursorResponseSchema(commentSchema)`. The cursor twin of `pageResponseSchema`.
 */
export function cursorResponseSchema<T extends z.ZodType>(
  item: T,
): z.ZodObject<{ data: z.ZodArray<T>; meta: typeof cursorMetaSchema }> {
  return z.object({ data: z.array(item), meta: cursorMetaSchema });
}

/** The same shape as a plain type, for services and controllers: `Promise<CursorPage<Comment>>`. */
export type CursorPage<T> = { data: T[]; meta: CursorMeta };
