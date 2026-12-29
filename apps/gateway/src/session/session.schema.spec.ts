import { sessionSchema, type Session } from './session.schema.ts';

const session: Session = {
  userId: '3f1c9a52-7f0e-4a51-9f0a-6f2f5f1f7a10',
  email: 'ann@example.com',
  givenName: 'Ann',
  familyName: 'Smith',
  role: 'user',
  csrfToken: 'csrf-value',
  accessToken: 'access-token',
  refreshToken: 'refresh-token',
  rememberMe: false,
  createdAt: Date.UTC(2026, 0, 1),
};

describe('sessionSchema', () => {
  it('returns a complete session with every field', () => {
    // `toEqual` compares all fields. `z.object` silently drops a field that is missing in the schema,
    // so if someone removed `refreshToken` from it, the token would be lost on every read.
    expect(sessionSchema.parse(session)).toEqual(session);
  });

  it.each(Object.keys(session))('refuses a session without %s', (field) => {
    // An older version of the gateway may have stored sessions without a field that we need today.
    // They must be refused here, or the code after this would work with `undefined`.
    const incomplete = { ...session, [field]: undefined };

    expect(sessionSchema.safeParse(incomplete).success).toBe(false);
  });

  it('refuses an unknown role', () => {
    // The role decides what a user may do, so a value that we don't know must never get through.
    const result = sessionSchema.safeParse({ ...session, role: 'superadmin' });

    expect(result.success).toBe(false);
  });

  it('ignores a field it does not know', () => {
    // During a deploy, a newer gateway may store an extra field. The older one, still running, must
    // accept that session. With a strict schema, the user would be logged out.
    const fromNewerVersion = { ...session, locale: 'bg' };

    expect(sessionSchema.parse(fromNewerVersion)).toEqual(session);
  });
});
