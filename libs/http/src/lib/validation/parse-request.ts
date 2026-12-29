import type { Request } from 'express';
import type { z } from 'zod';
import {
  requestPartSchema,
  type Locale,
  type RequestPart,
  type ValidationIssue,
} from '@blog/contracts';
import { ValidationError } from '../errors/app-error.ts';
import { negotiateLocale } from '../i18n/negotiate-locale.ts';
import { translateMessage } from './validation-texts.ts';
import { ZOD_ERROR_MAPS } from './zod-locales.ts';

/** A zod schema for each part of the request the endpoint reads; parts left out are not read. */
type RequestSchemas = Partial<Record<RequestPart, z.ZodType>>;

/**
 * What `parseRequest` returns: for each schema given, the type that schema produces.
 * `parseRequest(req, { body: createPostSchema })` is typed `{ body: CreatePost }`, so the
 * controller gets full types without writing a single one by hand.
 */
type ParsedRequest<S extends RequestSchemas> = {
  [K in keyof S]: S[K] extends z.ZodType ? z.output<S[K]> : never;
};

/**
 * Validates the parts of a request against zod schemas and returns them parsed and typed, or
 * throws a `ValidationError` (400 `VALIDATION_FAILED`) that lists every wrong field.
 *
 *   const { params, body } = parseRequest(req, { params: postIdSchema, body: updatePostSchema });
 *
 * A function the controller calls, not a middleware, for two reasons:
 * - Express 5 makes `req.query` a read-only getter, so a middleware cannot replace it with the
 *   parsed version (the usual Express 4 pattern; in Express 5 it throws).
 * - The return value keeps the exact types. A middleware would have to hand the data over through
 *   `req` or `res.locals`, where the type is lost and every controller would need a cast.
 *
 * Two rules it cannot enforce, so every schema must follow them:
 * - Strict objects (`z.strictObject`), so unknown fields such as `role` are rejected instead of
 *   silently dropped (mass assignment, ADR 0006).
 * - `z.coerce.number()` for numbers in `query` and `params`: those values are always strings.
 */
export function parseRequest<S extends RequestSchemas>(
  req: Request,
  schemas: S,
): ParsedRequest<S> {
  // zod's own messages, in the request's language. Passed to each parse rather than set globally
  // with `z.config`: requests in different languages run at the same time, and a global setting
  // would be whatever the last one set.
  const locale = negotiateLocale(req);
  const errorMap = ZOD_ERROR_MAPS[locale];
  const issues: ValidationIssue[] = [];
  const parsed: Partial<Record<RequestPart, unknown>> = {};

  // Every part is checked before deciding, so a bad query AND a bad body come back in one answer,
  // and a form can show all its messages at once.
  for (const part of requestPartSchema.options) {
    const schema = schemas[part];
    if (!schema) {
      continue;
    }

    const result = schema.safeParse(req[part], { error: errorMap });
    if (result.success) {
      parsed[part] = result.data;
    } else {
      issues.push(
        ...result.error.issues.flatMap((issue) =>
          toIssues(part, issue, locale),
        ),
      );
    }
  }

  if (issues.length > 0) {
    throw new ValidationError(issues);
  }

  // The only cast: TypeScript cannot follow a loop that fills an object key by key. It is safe
  // because the loop stored exactly one parsed value for each key of `schemas`.
  return parsed as ParsedRequest<S>;
}

/**
 * Turns one zod issue into the entries of the response's `errors` list.
 *
 * Usually one entry. The exception is a strict object that got unknown fields: zod reports them
 * all as ONE issue (`unrecognized_keys`, with `keys: ['role', 'authorId']`) whose path points at
 * the object. We split it into one entry per key, pointing at the key itself (`#/role`), so the
 * FE can name each field.
 */
function toIssues(
  part: RequestPart,
  issue: z.core.$ZodIssue,
  locale: Locale,
): ValidationIssue[] {
  if (issue.code === 'unrecognized_keys') {
    return issue.keys.map((key) => ({
      in: part,
      pointer: toPointer([...issue.path, key]),
      code: issue.code,
      detail: issue.message,
    }));
  }

  return [
    {
      in: part,
      pointer: toPointer(issue.path),
      code: issue.code,
      // Usually zod's sentence, already translated by the error map. If the schema named one of our
      // own texts, the message is only its key (`password.uppercase`) and becomes the text here.
      detail: translateMessage(issue.message, locale),
    },
  ];
}

/**
 * zod's path (`['tags', 0]`) as a JSON Pointer in URI fragment form (`#/tags/0`). An empty path,
 * meaning the whole part (for example a missing body), is `#`.
 */
function toPointer(path: readonly PropertyKey[]): string {
  // `['tags', 0]` → `['/tags', '/0']` → `'#/tags/0'`. An empty path joins to '', leaving `#`.
  return (
    '#' +
    path.map((segment) => `/${escapePointerSegment(String(segment))}`).join('')
  );
}

/**
 * JSON Pointer (RFC 6901) escaping. `/` separates levels, so a `/` inside a field name becomes
 * `~1`, and `~` itself becomes `~0`. Without it, a field named `a/b` would read as field `b`
 * inside field `a`.
 *
 * `~` first: doing `/` first would turn `a/b` into `a~1b`, and the `~` step would then wrongly
 * turn that into `a~01b`. (This is not URL encoding: `querystring.escape` would give `a%2Fb`,
 * which a JSON Pointer reader takes literally.)
 */
function escapePointerSegment(segment: string): string {
  return segment.replaceAll('~', '~0').replaceAll('/', '~1');
}
