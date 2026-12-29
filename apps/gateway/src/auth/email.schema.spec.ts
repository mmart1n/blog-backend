import { emailSchema } from './email.schema.ts';

describe('emailSchema', () => {
  it.each([
    { input: 'ann@example.com', reason: 'already clean' },
    { input: ' ann@example.com ', reason: 'spaces around it' },
    { input: 'Ann@Example.COM', reason: 'capital letters' },
    { input: ' Ann@Example.com ', reason: 'both' },
  ])('cleans "$input" to ann@example.com ($reason)', ({ input }) => {
    const result = emailSchema.safeParse(input);

    // All of them reach the same mailbox, so they must come out the same. The rate limiter counts
    // what comes out: a spelling that came out differently would give an attacker 5 more guesses.
    expect(result.data).toBe('ann@example.com');
  });

  it('keeps the part after a plus sign', () => {
    const result = emailSchema.safeParse('ann+blog@example.com');

    // Gmail delivers this to `ann@example.com`, but other mail providers may not. For Cognito it is
    // a different account, so it gets its own count too.
    expect(result.data).toBe('ann+blog@example.com');
  });

  it.each([
    { input: 'hello', reason: 'no @' },
    { input: 'ann@example', reason: 'no dot in the domain' },
    { input: 'ann smith@example.com', reason: 'a space inside' },
    { input: '', reason: 'empty' },
    { input: '   ', reason: 'only spaces' },
    { input: ['ann@example.com'], reason: 'a list, not a text' },
    { input: 42, reason: 'a number' },
    { input: undefined, reason: 'missing' },
  ])('refuses $input ($reason)', ({ input }) => {
    // The body is whatever someone chose to send, so also values that are not text. `safeParse`
    // must refuse them; if it threw instead, the limiter would take that for a Redis outage.
    expect(emailSchema.safeParse(input).success).toBe(false);
  });

  it('accepts an email of 254 characters and refuses one of 255', () => {
    const domain = '@example.com';
    const longest = 'a'.repeat(254 - domain.length) + domain;

    // Both sides of the limit. With only a much longer email, a wrong number (such as 256, a common
    // mix-up) would go unnoticed.
    expect(emailSchema.safeParse(longest).success).toBe(true);
    expect(emailSchema.safeParse(`a${longest}`).success).toBe(false);
  });
});
