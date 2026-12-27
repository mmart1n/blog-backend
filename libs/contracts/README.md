# @blog/contracts

The contract between our services and their clients: the types and zod schemas that both sides rely on. A service builds its responses and events from these, and the FE (and every other consumer) can trust their shape.

What it holds, as the milestones land it:

- **Errors** (M4): the stable error codes (`ROUTE_NOT_FOUND`, `INTERNAL_ERROR`, ...) and the schema of an RFC 9457 `application/problem+json` response. Clients branch on the `code`, never on the message text, which is translated.
- **Pagination** (M4): page pagination for posts (`{ data, meta: { page, pageSize, totalItems, totalPages } }`) and cursor pagination for comments (`{ data, meta: { nextCursor, hasMore } }`).
- **Events** (M10): the envelope `{ id, type, version, occurredAt, correlationId, data }` and the schema of each event on SNS/SQS.

Each type comes from its zod schema (`z.infer`), so the runtime check and the static type can never disagree. From M7 the same schemas generate `openapi.json`.

## Rules that make it a contract

- **Light dependencies only:** zod, nothing else. No Express, no Node-only APIs, no database client. Anything must be able to import it, including code that does not run on Node.
- **No logic:** types, schemas and constants. Behaviour lives in the services and in `@blog/http`.
- **Add, never rename or remove:** a client written against today's contract must keep working. A renamed error code or field breaks the FE without any compiler noticing. A breaking change needs a new version (a new event `version`, or a new API version under `/api/v2`), so old and new clients can run side by side.
