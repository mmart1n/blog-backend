import { z } from 'zod';
import { errorCodeSchema } from './error-code.ts';
import { validationIssueSchema } from './validation-issue.ts';

/**
 * The body of every error response: RFC 9457 "Problem Details for HTTP APIs", sent with the
 * content type `application/problem+json`. One format for every error of every endpoint, so the
 * FE handles errors in one place instead of one special case per endpoint.
 *
 *   {
 *     "type": "https://github.com/…/docs/errors.md#route_not_found",
 *     "title": "Route not found",
 *     "status": 404,
 *     "detail": "No route for GET /nope.",
 *     "instance": "urn:uuid:01938a7c-…",
 *     "code": "ROUTE_NOT_FOUND"
 *   }
 *
 * Not `.strict()`, on purpose. Strict mode rejects unknown fields, which is right for input (a
 * request body must not sneak in `role`), but wrong for a response that clients read: later PRs
 * add fields (for example the list of invalid fields of a validation error), and a strict client
 * would then reject every new response. The contract rule is "add, never remove", so readers
 * must tolerate additions. zod's default drops unknown fields instead of failing.
 */
export const problemDetailsSchema = z.object({
  // A link that identifies the kind of problem and leads to its documentation (the RFC asks for
  // a URI, ideally one a developer can open): this code's entry in `docs/errors.md`.
  type: z.url(),
  // Short summary of the kind of problem, the same every time it happens ("Route not found").
  title: z.string(),
  // The HTTP status, repeated in the body as the RFC asks: it survives when a proxy or a log
  // keeps only the body. Errors are always 4xx (client's fault) or 5xx (ours).
  status: z.number().int().min(400).max(599),
  // Explanation of this particular occurrence ("No route for GET /nope.").
  detail: z.string().optional(),
  // Identifies this one occurrence: the request's correlation id as `urn:uuid:<id>`. A user can
  // quote it in a bug report, and it finds every log line of that request.
  instance: z.string().optional(),
  // Our stable code: the only field the FE branches on (see `error-code.ts`).
  code: errorCodeSchema,
  // Only on `VALIDATION_FAILED`: one entry per wrong field (see `validation-issue.ts`). RFC 9457
  // allows extra members like this one and `code`.
  errors: z.array(validationIssueSchema).optional(),
});

export type ProblemDetails = z.infer<typeof problemDetailsSchema>;

/**
 * The content type of an error response. Not plain `application/json`: the RFC's own type tells a
 * client "this body is an error in the standard shape" before it reads a single field.
 */
export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

/**
 * Where the error codes are documented. Each problem's `type` is this URL plus the code's anchor,
 * built in `@blog/http`: this library holds only data, no logic.
 */
export const ERROR_DOCS_URL =
  'https://github.com/mmart1n/blog-backend/blob/main/docs/errors.md';
