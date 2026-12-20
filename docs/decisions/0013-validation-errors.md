# 0013: Validation errors

Status: accepted

## Context
ADR 0006 requires every request body, query and path parameter to be parsed with a strict zod schema. ADR 0012 fixes the error format (problem+json with a stable `code`). What it leaves open is how a validation failure tells the client which fields are wrong, in a shape the FE can map onto a form, in EN and BG.

## Decision
- **One code, `VALIDATION_FAILED` (400), with an `errors` list:** one entry per wrong field, `{ in, pointer, code, detail }`. The shape follows the example in RFC 9457 itself, which uses an `errors` member with a JSON Pointer.
  - `in` is the part of the request (`body`, `query`, `params`), because the same name can exist in two parts.
  - `pointer` is a JSON Pointer (RFC 6901) as a URI fragment (`#/tags/0`), escaped as the RFC requires.
  - `code` is zod's issue code, typed as a plain string so a new zod code never breaks a client.
  - `detail` is zod's own message in the request's language, from zod's built-in locales, passed per parse.
- **Every problem in one answer:** all parts are checked before answering, and an unknown-fields issue is split into one entry per field, so a form can show every message at once.
- **Validation is a function, `parseRequest`, called by the controller:** it returns the parsed values with their exact types. Not a middleware, because Express 5 makes `req.query` read-only and a middleware loses the types.
- **Body parser failures get their own codes:** `MALFORMED_JSON` (400) and `PAYLOAD_TOO_LARGE` (413), with no `detail`, because the parser's message quotes the client's input.

## Consequences
- Every schema must be a `z.strictObject` and coerce query and path numbers. `parseRequest` cannot check this; review does.
- Validation messages are zod's wording. Changing it means our own error map per locale, which is possible later without changing the response shape.
- When unknown fields are split into one entry per field, each entry carries zod's combined message (`Unrecognized keys: "role", "authorId"`). The pointer is exact; only the text is shared.

## Alternatives considered
- **An `errors` object keyed by field name** (`{ "title": ["too short"] }`): simple, but ambiguous for nested fields, array items and the same name in query and body.
- **One error per response (the first problem only):** the client fixes its input one round trip at a time.
- **Our own translated messages per zod code:** more control over wording, but dozens of strings to maintain per language, which zod already ships.
- **A validation middleware:** the usual Express 4 pattern, broken by the read-only `req.query` in Express 5, and it loses the types.
