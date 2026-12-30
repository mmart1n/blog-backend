import {
  ABSOLUTE_SESSION_DURATION_S,
  calculateSessionTtlSeconds,
} from './session-lifetime.ts';

const DAY_MS = 86_400_000;
// Any fixed moment works. Fixed, so that the result never depends on when the test runs.
const LOGIN = Date.UTC(2026, 0, 1);

describe('calculateSessionTtlSeconds', () => {
  it.each([
    { daysLater: 0, rememberMe: false, expected: 86_400, meaning: '24 hours' },
    { daysLater: 0, rememberMe: true, expected: 2_592_000, meaning: '30 days' },
    {
      daysLater: 100,
      rememberMe: true,
      expected: 2_592_000,
      meaning: '30 days again',
    },
    {
      daysLater: 360,
      rememberMe: true,
      expected: 432_000,
      meaning: 'only the 5 days that are left',
    },
    {
      daysLater: 364.5,
      rememberMe: false,
      expected: 43_200,
      meaning: 'only the 12 hours that are left',
    },
  ])(
    'gives $meaning, $daysLater days after the login (remember me: $rememberMe)',
    ({ daysLater, rememberMe, expected }) => {
      // The first three rows protect the idle limit, which starts again on every request. The last
      // two protect the absolute limit: without it, a stolen session id would work forever.
      const now = LOGIN + daysLater * DAY_MS;

      expect(calculateSessionTtlSeconds(LOGIN, rememberMe, now)).toBe(expected);
    },
  );

  it('rounds down to whole seconds', () => {
    // 1.999 seconds before the end. Redis refuses a number like 1.999, and rounding up to 2 would let
    // the session live past its last day.
    const now = LOGIN + ABSOLUTE_SESSION_DURATION_S * 1_000 - 1_999;

    expect(calculateSessionTtlSeconds(LOGIN, true, now)).toBe(1);
  });

  it('gives 0 for a session that is already too old', () => {
    // Normally Redis has deleted such a session already. If one is still there, it must get no more
    // time, and the result must not be a negative number.
    const now = LOGIN + 400 * DAY_MS;

    expect(calculateSessionTtlSeconds(LOGIN, true, now)).toBe(0);
  });
});

describe('ABSOLUTE_SESSION_DURATION_S', () => {
  it('is 365 days in seconds', () => {
    // Written as a plain number on purpose. With the same calculation as in the code, a mistake such
    // as milliseconds instead of seconds would be in both places, and the test would still pass.
    expect(ABSOLUTE_SESSION_DURATION_S).toBe(31_536_000);
  });
});
