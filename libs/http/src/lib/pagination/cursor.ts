import { z } from 'zod';

// An opaque cursor is a small object (for example `{ id: 'c4' }`, "continue after comment c4")
// turned into JSON and then into base64url, so it is safe in a URL: `?cursor=eyJpZCI6ImM0In0`.
// The FE only passes it back. It is not encrypted: anyone can decode it, change it and send it
// back, so the server checks it again on the way in (ADR 0006).

/** Turns a cursor value into the string sent to the client as `nextCursor`. */
export function encodeCursor(value: unknown): string {
  // base64url, not plain base64: base64 uses `+`, `/` and `=`, which mean something else in a URL
  // (`+` is read as a space), so the cursor would arrive changed.
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

/**
 * A zod schema for a cursor in the query string: it decodes the string and checks the result
 * against `schema`. Use it inside the query schema given to `parseRequest`, so a bad cursor gets
 * the usual 400 at `#/cursor`, in the user's language.
 */
export function cursorSchema<S extends z.ZodType>(schema: S) {
  // The steps run in order on the same value: is it a string, is it non-empty (zod's own checks),
  // then the `transform` function (our code). zod cannot see whether our code found a problem, so
  // the function tells it with `ctx.addIssue`.
  return z
    .string()
    .min(1)
    .transform((value, ctx) => {
      // A second, separate parse: its issues come back to us only, they do not reach the outer one.
      const result = schema.safeParse(decodeJson(value));

      if (!result.success) {
        // Tells zod "this value is invalid": the issue joins the same list as zod's own issues in
        // this parse. zod then adds the path (`['cursor']`, from the query object around us) and,
        // since there is no `message`, "Invalid input" in the user's language. `parseRequest`
        // turns it into `{ in: 'query', pointer: '#/cursor', ... }` like any other field.
        //
        // One issue with no details, whatever went wrong inside: the inner parse's issues are
        // dropped on purpose. Passing them on (`#/cursor/id: expected uuid`) would tell a client
        // what our cursors contain.
        ctx.addIssue({ code: 'custom', input: value });
        // "No value": keeps the result type to the cursor alone, instead of the cursor or `void`.
        return z.NEVER;
      }

      return result.data;
    });
}

/**
 * The reverse of `encodeCursor`: base64url, then JSON. `undefined` for garbage, which then fails
 * the cursor schema like any other wrong value (cursor schemas are objects, so they never accept
 * `undefined`).
 */
function decodeJson(value: string): unknown {
  try {
    // `Buffer.from` never throws on bad base64url, it skips the characters it does not know.
    // `JSON.parse` is the step that throws, on anything that is not JSON.
    return JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
}
