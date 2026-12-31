import { readIdToken } from './id-token.ts';

// What Cognito writes into Ann's ID token. The last three are claims that we don't use.
const CLAIMS = {
  sub: 'user-1',
  email: 'ann@example.com',
  given_name: 'Ann',
  family_name: 'Lee',
  iss: 'http://localhost:4566/pool',
  token_use: 'id',
  exp: 1_800_000_000,
};

/** Builds a token like Cognito's: `header.payload.signature`. */
// The signature is not a real one. `readIdToken` doesn't check it, see the comment there.
function createIdToken(claims: Record<string, unknown>): string {
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString('base64url');

  return `${encode({ alg: 'RS256' })}.${encode(claims)}.signature`;
}

describe('readIdToken', () => {
  it('returns the user with our field names, without the other claims', () => {
    // `toEqual` also fails for a field too many. The result goes into the session, so a claim that
    // we don't know should not get in there.
    expect(readIdToken(createIdToken(CLAIMS))).toEqual({
      userId: 'user-1',
      email: 'ann@example.com',
      givenName: 'Ann',
      familyName: 'Lee',
      role: 'user',
    });
  });

  it('reads names that are not in Latin letters', () => {
    const token = createIdToken({
      ...CLAIMS,
      given_name: 'Мартин',
      family_name: 'Щерев',
    });

    // Each of these letters is two bytes long. With the wrong text encoding, the name would come out
    // as something like `ÐœÐ°Ñ€`.
    expect(readIdToken(token)).toMatchObject({
      givenName: 'Мартин',
      familyName: 'Щерев',
    });
  });

  it.each([
    { groups: ['admin'], role: 'admin' },
    { groups: ['editors', 'admin'], role: 'admin' },
    { groups: ['editors'], role: 'user' },
    // Only the exact name counts, not a name that contains it.
    { groups: ['not-admin'], role: 'user' },
    { groups: [], role: 'user' },
  ])('gives the role $role for the groups $groups', ({ groups, role }) => {
    const token = createIdToken({ ...CLAIMS, 'cognito:groups': groups });

    // The role decides who may write and delete posts, so a mistake here would be a security hole.
    expect(readIdToken(token).role).toBe(role);
  });

  it.each(['sub', 'email', 'given_name', 'family_name'])(
    'throws if the claim %s is missing',
    (claim) => {
      const token = createIdToken({ ...CLAIMS, [claim]: undefined });

      // Better a failed login than a session for a user without an id. It would mean that the
      // settings of the user pool have changed, and with an error we find out.
      expect(() => readIdToken(token)).toThrow(claim);
    },
  );

  it.each([
    { problem: 'is empty', token: '' },
    { problem: 'has no payload', token: 'only-one-part' },
    { problem: 'has a payload that is not JSON', token: 'a.b.c' },
  ])('throws if the token $problem', ({ token }) => {
    expect(() => readIdToken(token)).toThrow();
  });
});
