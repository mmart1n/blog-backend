import { validationIssueSchema } from './validation-issue.ts';

// One valid issue. Tests never change it: each builds a copy with one field changed,
// `{ ...validIssue, in: 'headers' }`, so every test starts from the same valid issue and fails only
// because of the field it is about. (Assigning to it, `validIssue.in = 'headers'`, would leak into
// every later test; `as const` makes TypeScript refuse that.)
const validIssue = {
  in: 'body',
  pointer: '#/title',
  code: 'too_small',
  detail: 'Too short',
} as const;

describe('validationIssueSchema', () => {
  // A wrong value can come from any of the three parts the server validates.
  it.each(['body', 'query', 'params'])('accepts an issue in the %s', (part) => {
    expect(
      validationIssueSchema.safeParse({ ...validIssue, in: part }).success,
    ).toBe(true);
  });

  // Headers and cookies are not validated by schema, so they cannot be named here.
  it('rejects a request part that is not body, query or params', () => {
    expect(
      validationIssueSchema.safeParse({ ...validIssue, in: 'headers' }).success,
    ).toBe(false);
  });

  // The pointer is a URI fragment (`#/title`): a bare path or field name is a bug in our
  // conversion from zod's paths.
  it.each(['/title', 'title'])(
    'rejects the pointer %j, which does not start with #',
    (pointer) => {
      expect(
        validationIssueSchema.safeParse({ ...validIssue, pointer }).success,
      ).toBe(false);
    },
  );

  // Protects `code` being a plain string: a new issue code in a zod update must not make a client
  // reject the whole error response.
  it('accepts a zod issue code it has never seen', () => {
    expect(
      validationIssueSchema.safeParse({
        ...validIssue,
        code: 'some_future_code',
      }).success,
    ).toBe(true);
  });
});
