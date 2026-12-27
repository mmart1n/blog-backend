# 0014: Pagination

Status: accepted

## Context
Posts and comments are lists that grow without limit, so no endpoint may return a whole list at once. CLAUDE.md already fixes the two response shapes the FE relies on. ADR 0006 requires cursors to be checked after decoding. What was open: the limits, the cursor format, and how a bad cursor is reported.

## Decision
- **Pages for posts:** `?page=&pageSize=`, answered with `{ data, meta: { page, pageSize, totalItems, totalPages } }`. `totalPages` is computed by one helper, `toPageResponse`, from `totalItems` (a count query), never from the length of the current page.
- **Cursors for comments:** `?cursor=&limit=`, answered with `{ data, meta: { nextCursor, hasMore } }`. `nextCursor` is `null` on the last slice, never left out. A cursor points at an item, so comments added or deleted between two requests neither repeat nor go missing, which page numbers cannot promise.
- **Limits:** default 20, maximum 100 per request, for both. Query schemas are strict and coerce numbers, like every other query (ADR 0013).
- **Cursor format:** the server's own small object as JSON, then base64url. Opaque: the FE only passes it back. Encoded, not encrypted.
- **Checked inside the query schema:** `cursorSchema(shape)` decodes the string in a zod `transform` and checks it against `shape`. Any failure is one `custom` issue at `#/cursor` with zod's own "Invalid input" in the request's language, so it travels through `parseRequest` as a normal `VALIDATION_FAILED`. The inner issues are dropped, so a response never describes what a cursor contains.

## Consequences
- No new error code: a bad cursor is a wrong query field. The FE answers it by loading the list from the start.
- Each list chooses its cursor's shape (for comments, likely `{ createdAt, id }`, see M9). Changing it later only breaks cursors that clients hold at that moment, which then fail as above.
- Page pagination still uses `OFFSET`, which slows down deep in a big list. Fine for a blog's post list; a long list would use cursors.

## Alternatives considered
- **Signed (HMAC) cursors:** they make tampering detectable, but checking the decoded value already makes it harmless: a changed cursor can only point somewhere else in a public list. One more secret to manage for no gain here.
- **A separate `INVALID_CURSOR` code:** the FE would need a special case for what is just a wrong field.
- **Page numbers for comments too:** simpler, but items repeat or vanish while people are commenting, the very moment the list is being read.
- **Decoding in a separate `decodeCursor` that throws:** it would have to write its own error text and find the request's language itself, duplicating what `parseRequest` already does.
