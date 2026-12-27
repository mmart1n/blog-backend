import { ErrorCode, errorCodeSchema } from './error-code.ts';

describe('ErrorCode', () => {
  it('gives every code a constant with the same name', () => {
    // `ErrorCode.ROUTE_NOT_FOUND` must be exactly 'ROUTE_NOT_FOUND': code that uses the constant
    // and a client that compares the string must agree. `toBe`, not `toMatch`: `toMatch` only
    // checks that the value *contains* the key.
    for (const [name, code] of Object.entries(ErrorCode)) {
      expect(code).toBe(name);
    }
  });

  it('rejects a code that is not in the list', () => {
    // Only the documented codes may appear in a response; a typo must not slip through.
    expect(errorCodeSchema.safeParse('NOT_A_CODE').success).toBe(false);
  });
});
