import { toPageResponse } from './page-response.ts';

// Page 2 of a 5-item list at 2 per page. `totalItems` (5) differs from the number of items on
// this page (2) on purpose: a mix-up between the two shows up as a wrong `totalPages`.
const data = [{ id: '3' }, { id: '4' }];
const meta = { page: 2, pageSize: 2, totalItems: 5 } as const;

describe('toPageResponse', () => {
  // The items go out unchanged, and the meta the caller gave is kept, plus `totalPages`.
  it('keeps the items and the meta it was given', () => {
    expect(toPageResponse(data, meta)).toEqual({
      data,
      meta: { ...meta, totalPages: 3 },
    });
  });

  // The items do not matter for the page count, so these pass an empty list: only `totalItems`
  // and `pageSize` decide it.
  it.each([
    { totalItems: 0, pageSize: 20, expectedPages: 0 },
    { totalItems: 40, pageSize: 20, expectedPages: 2 },
    { totalItems: 41, pageSize: 20, expectedPages: 3 },
  ])(
    'has $expectedPages pages for $totalItems items at $pageSize per page',
    ({ totalItems, pageSize, expectedPages }) => {
      const result = toPageResponse([], { page: 1, pageSize, totalItems });

      expect(result.meta.totalPages).toBe(expectedPages);
    },
  );
});
