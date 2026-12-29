# 0013: Validation errors

Status: accepted

## Context
ADR 0006 requires every request body, query and path parameter to be parsed with a strict zod schema. ADR 0012 fixes the error format (problem+json with a stable `code`). What it leaves open is how a validation failure tells the client which fields are wrong, in a shape the FE can map onto a form, in EN and BG.

## Decision
- **One code, `VALIDATION_FAILED` (400), with an `errors` list:** one entry per wrong field, `{ in, pointer, code, detail }`. The shape follows the example in RFC 9457 itself, which uses an `errors` member with a JSON Pointer.
  - `in` is the part of the request (`body`, `query`, `params`), because the same name can exist in two parts.
  - `pointer` is a JSON Pointer (RFC 6901) as a URI fragment (`#/tags/0`), escaped as the RFC requires.
  - `code` is zod's issue code, typed as a plain string so a new zod code never breaks a client.
  - `detail` is zod's own message in the request's language, from zod's built-in locales, passed per parse. Where zod's message would not help a user, it is a text of ours.
- **Our own texts, only where zod's don't help** (added in M5). For a pattern, zod says `Invalid string: must match pattern /[A-Z]/`. The schema names one of our texts by its key, `validationText('password.uppercase')`, and `parseRequest` replaces the key with the text in the request's language. The schema can't hold the text itself: it is created once, for all languages, and zod prefers a text from the schema to the translated one. All texts are in one typed table in `libs/http`, so a misspelled key or a text missing in one language fails the build.
- **Every problem in one answer:** all parts are checked before answering, and an unknown-fields issue is split into one entry per field, so a form can show every message at once.
- **Validation is a function, `parseRequest`, called by the controller:** it returns the parsed values with their exact types. Not a middleware, because Express 5 makes `req.query` read-only and a middleware loses the types.
- **Body parser failures get their own codes:** `MALFORMED_JSON` (400), `PAYLOAD_TOO_LARGE` (413), `UNSUPPORTED_CONTENT_ENCODING` and `UNSUPPORTED_CHARSET` (415), with no `detail`, because the parser's message quotes the client's input or names internals.
- **Every other client error from the parser gets `BAD_REQUEST`, at the parser's own 4xx status:** a body cut off halfway, a wrong `Content-Length`, a gzip body that does not unpack. They are recognized by `status` 400 to 499 together with `expose: true`, the mark the `http-errors` package (used by the parser) puts on client errors, not by a list of `type`s: a corrupt gzip body arrives with no `type` at all. Without this, each would be a 500, and a client could produce 500s (and Sentry reports, once error reporting lands in #109) at will with one header.
- **A path value the router cannot decode gets `MALFORMED_URL` (400):** Express's router decodes each route parameter and, on a broken `%` escape, throws a `URIError` with `status: 400` but no `expose`. The fallback above refuses it on purpose, so this one case is named: a `URIError` **and** `status: 400`. Our own `URIError`s (no `status`) stay 500s, because they are bugs.

## Consequences
- Every schema must be a `z.strictObject` and coerce query and path numbers. `parseRequest` cannot check this; review does.
- Most validation messages are zod's wording. A new rule that a user can break by typing, above all one with a pattern, needs a text of ours. TypeScript can't check that; review does.
- `code` stays zod's, also for our own texts. So the FE can't tell "no digit" from "no symbol" by the code: both are `invalid_format`. It shows the `detail`.
- When unknown fields are split into one entry per field, each entry carries zod's combined message (`Unrecognized keys: "role", "authorId"`). The pointer is exact; only the text is shared.

## Alternatives considered
- **An `errors` object keyed by field name** (`{ "title": ["too short"] }`): simple, but ambiguous for nested fields, array items and the same name in query and body.
- **One error per response (the first problem only):** the client fixes its input one round trip at a time.
- **Our own translated messages per zod code:** more control over wording, but dozens of strings to maintain per language, which zod already ships.
- **Our own texts through `.refine()` with a key in its `params`, read by the error map:** zod's documented place for extra data. But a pattern inside `.refine()` is a function that zod can't look into, so the rule would be missing from `openapi.json`, and every `code` would become `custom`.
- **One code per parser `type`, and nothing else:** precise, but misses errors without a `type` (corrupt gzip) and any type a new parser version adds, and those would fall back to 500.
- **Trusting any `status` field below 500:** catches more, but any library's error that carries a `status` for its own reasons (say, the answer of another server) would turn a failure on our side into the client's 400 and hide it.
- **A validation middleware:** the usual Express 4 pattern, broken by the read-only `req.query` in Express 5, and it loses the types.
