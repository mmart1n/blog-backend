import { z } from 'zod';

/**
 * The part of the request a wrong value came from. The same field name can exist in two parts
 * (`?page=` in the query and `page` in the body), so the pointer alone would be ambiguous.
 */
export const requestPartSchema = z.enum(['query', 'body', 'params']);

/** Type and constant with the same name, the same pattern as `ErrorCode`. */
export type RequestPart = z.infer<typeof requestPartSchema>;

export const RequestPart = requestPartSchema.enum;

/**
 * One problem with one field of the request, inside the `errors` list of a `VALIDATION_FAILED`
 * response. The shape follows the example in RFC 9457 itself (section 3), so it is not our own
 * invention:
 *
 *   { "in": "body", "pointer": "#/title", "code": "too_small", "detail": "Too small: ..." }
 *
 * A request with three wrong fields gets three entries, so a form can show every message at once
 * instead of one per submit.
 */
export const validationIssueSchema = z.object({
  in: requestPartSchema,
  // A JSON Pointer (RFC 6901) to the field, written as a URI fragment, so it starts with `#`:
  // `#/title`, `#/tags/0` (first item of `tags`), `#` (the whole body, for example when it is
  // missing). The FE uses it to put the message under the right input.
  pointer: z.string().startsWith('#'),
  // zod's issue code (`too_small`, `invalid_type`, `unrecognized_keys`, ...). A plain string, not
  // an enum: zod can add codes in a minor update, and a client must not break when it does.
  code: z.string(),
  // The message for people, in the request's language: zod's own, or a text of ours where zod's
  // would not help a user.
  detail: z.string(),
});

export type ValidationIssue = z.infer<typeof validationIssueSchema>;
