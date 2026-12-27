import { ERROR_DOCS_URL, problemDetailsSchema } from './problem.ts';

// The smallest valid problem response: only the fields every error must have.
const requiredFieldsOnly = {
  type: `${ERROR_DOCS_URL}#route_not_found`,
  title: 'Route not found',
  status: 404,
  code: 'ROUTE_NOT_FOUND',
};

// A complete one, as the error middleware sends it. Tests change one field at a time with a
// spread, `{ ...validProblem, status: 200 }`, so each test shows exactly what it varies.
const validProblem = {
  ...requiredFieldsOnly,
  detail: 'No route for GET /nope.',
  instance: 'urn:uuid:01938a7c-0000-7000-8000-000000000000',
};

describe('problemDetailsSchema', () => {
  it('accepts a complete problem response', () => {
    expect(problemDetailsSchema.safeParse(validProblem).success).toBe(true);
  });

  it('accepts a problem without detail and instance', () => {
    // Both are optional in RFC 9457: an error may have nothing more to say than its title.
    expect(problemDetailsSchema.safeParse(requiredFieldsOnly).success).toBe(
      true,
    );
  });

  it('accepts a list of validation issues and keeps it', () => {
    // A `VALIDATION_FAILED` response carries one entry per wrong field. The list must come through
    // parsing intact: the FE reads every entry to show each message under its input.
    const validationProblem = {
      ...requiredFieldsOnly,
      type: `${ERROR_DOCS_URL}#validation_failed`,
      title: 'Invalid request',
      status: 400,
      code: 'VALIDATION_FAILED',
      errors: [
        {
          in: 'body',
          pointer: '#/title',
          code: 'too_small',
          detail: 'Too short',
        },
      ],
    };

    expect(problemDetailsSchema.parse(validationProblem)).toEqual(
      validationProblem,
    );
  });

  it.each([200, 302, 600])(
    'rejects status %i, which is not an error status',
    (status) => {
      // A problem response is always an error: 4xx (the client's fault) or 5xx (ours).
      expect(
        problemDetailsSchema.safeParse({ ...validProblem, status }).success,
      ).toBe(false);
    },
  );

  it('rejects an unknown error code', () => {
    // The FE branches on `code`, so only codes from the documented list may appear.
    expect(
      problemDetailsSchema.safeParse({ ...validProblem, code: 'NOT_A_CODE' })
        .success,
    ).toBe(false);
  });

  it('rejects a type that is not a URL', () => {
    // RFC 9457 makes `type` a URI; ours always links to the code's documentation.
    expect(
      problemDetailsSchema.safeParse({
        ...validProblem,
        type: 'route-not-found',
      }).success,
    ).toBe(false);
  });

  it('still reads a response with fields added later, and drops them', () => {
    // Protects the contract rule "add, never remove": a later PR adds fields (here a made-up
    // `retryAfter`), and a client using an older copy of this schema must keep working.
    // With `.strict()`, this response would be rejected. `parse` rather than `safeParse`: it
    // returns the data or throws, and a throw fails the test with zod's own explanation.
    const parsed = problemDetailsSchema.parse({
      ...validProblem,
      retryAfter: 42,
    });

    expect(parsed).not.toHaveProperty('retryAfter');
  });
});
