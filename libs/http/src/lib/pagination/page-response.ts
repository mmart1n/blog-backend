import type { Page, PageMeta } from '@blog/contracts';

/**
 * Builds a page response, `{ data, meta }`, and computes `totalPages` so no endpoint has to.
 * `totalPages` cannot be passed in, so it can never disagree with the other numbers.
 */
export function toPageResponse<T>(
  data: T[],
  meta: Omit<PageMeta, 'totalPages'>,
): Page<T> {
  return {
    data,
    meta: {
      ...meta,
      // Uses `totalItems` (the whole list, from a separate count query), never `data.length`
      // (only this page). Rounded up: 41 items at 20 per page is 3 pages, the last one with 1 item.
      // An empty list gives 0 pages.
      totalPages: Math.ceil(meta.totalItems / meta.pageSize),
    },
  };
}
