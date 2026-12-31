import {
  confirmSchema,
  loginSchema,
  registerSchema,
  resendCodeSchema,
} from './auth.schemas.ts';

// A body that passes, so each test only changes the one field it is about.
const VALID_REGISTER_BODY = {
  email: 'ann@example.com',
  password: 'Password1!',
  givenName: 'Ann',
  familyName: 'Lee',
};

/** Parses a register body and returns the fields that were refused, one entry per broken rule. */
function refusedRegisterFields(changes: Record<string, unknown>): string[] {
  const result = registerSchema.safeParse({
    ...VALID_REGISTER_BODY,
    ...changes,
  });
  return result.error?.issues.map((issue) => issue.path.join('.')) ?? [];
}

describe('registerSchema', () => {
  it('cleans the email and the names', () => {
    const result = registerSchema.safeParse({
      ...VALID_REGISTER_BODY,
      email: ' Ann@Example.com ',
      givenName: ' Ann ',
      familyName: ' Lee ',
    });

    // The cleaned email is what Cognito must get. The rate limiter counts the same cleaned email,
    // so the two always mean the same person.
    expect(result.data).toEqual(VALID_REGISTER_BODY);
  });

  describe('password', () => {
    it.each([
      { password: 'Passwo1!', reason: 'exactly 8 characters' },
      { password: `Aa1!${'x'.repeat(252)}`, reason: 'exactly 256 characters' },
      { password: 'Pass word1!', reason: 'a space in the middle' },
      { password: 'Парола-Aa1', reason: 'Cyrillic letters next to Latin ones' },
    ])('accepts a password with $reason', ({ password }) => {
      expect(refusedRegisterFields({ password })).toEqual([]);
    });

    it.each([
      { password: 'Passw1!', reason: 'only 7 characters' },
      { password: `Aa1!${'x'.repeat(253)}`, reason: '257 characters' },
      { password: 'password1!', reason: 'no uppercase letter' },
      { password: 'PASSWORD1!', reason: 'no lowercase letter' },
      { password: 'Password!!', reason: 'no digit' },
      { password: 'Password11', reason: 'no symbol' },
      { password: 'Password1😀', reason: 'an emoji as its only symbol' },
      { password: ' Password1!', reason: 'a space at the start' },
      { password: 'Password1! ', reason: 'a space at the end' },
    ])('refuses a password with $reason', ({ password }) => {
      // Exactly one entry: each password breaks one rule only. So if someone deletes a rule, its
      // row fails, and no other rule can hide it.
      //
      // Every rule matters here. A weak password that gets through reaches Cognito, and Cognito's
      // answer shows whether the email is registered.
      expect(refusedRegisterFields({ password })).toEqual(['password']);
    });

    it('reports every broken rule at once', () => {
      // `weak` is too short and has no uppercase letter, no digit and no symbol. With one problem
      // per answer, the user would need four tries, and only 5 are allowed in 15 minutes.
      expect(refusedRegisterFields({ password: 'weak' })).toHaveLength(4);
    });

    it.each([...'^$*.[]{}()?"!@#%&/\\,><\':;|_~`+=-'])(
      'accepts %s as the symbol',
      (symbol) => {
        // Every symbol on Cognito's list. In the regex, some of them need a `\` in front, and it is
        // easy to lose one while editing it.
        expect(
          refusedRegisterFields({ password: `Password1${symbol}` }),
        ).toEqual([]);
      },
    );
  });

  describe.each(['givenName', 'familyName'])('%s', (field) => {
    it.each(['José', 'Анна-Мария', 'O’Neil', 'x'.repeat(50)])(
      'accepts %s',
      (name) => {
        expect(refusedRegisterFields({ [field]: name })).toEqual([]);
      },
    );

    it.each([
      { name: '', reason: 'an empty name' },
      { name: '   ', reason: 'only spaces' },
      { name: 'x'.repeat(51), reason: '51 characters' },
      { name: 'Ann\nLee', reason: 'a line break' },
    ])('refuses $reason', ({ name }) => {
      expect(refusedRegisterFields({ [field]: name })).toEqual([field]);
    });
  });

  it.each(['email', 'password', 'givenName', 'familyName'])(
    'refuses a body without %s',
    (field) => {
      expect(refusedRegisterFields({ [field]: undefined })).toEqual([field]);
    },
  );
});

describe('confirmSchema', () => {
  it('cleans the email and the code', () => {
    const result = confirmSchema.safeParse({
      email: ' Ann@Example.com ',
      confirmationCode: ' 012345 ',
    });

    // The 0 at the start must survive. If the code were turned into a number, it would become
    // 12345, and Cognito would refuse a correct code.
    expect(result.data).toEqual({
      email: 'ann@example.com',
      confirmationCode: '012345',
    });
  });

  it.each([
    { confirmationCode: '12345', reason: '5 digits' },
    { confirmationCode: '1234567', reason: '7 digits' },
    { confirmationCode: '12a456', reason: 'a letter in it' },
    { confirmationCode: 123456, reason: 'a number instead of a text' },
    { confirmationCode: undefined, reason: 'no value' },
  ])('refuses a code with $reason', ({ confirmationCode }) => {
    const result = confirmSchema.safeParse({
      email: 'ann@example.com',
      confirmationCode,
    });

    expect(result.error?.issues.map((issue) => issue.path)).toEqual([
      ['confirmationCode'],
    ]);
  });
});

describe('resendCodeSchema', () => {
  it('cleans the email', () => {
    const result = resendCodeSchema.safeParse({ email: ' Ann@Example.com ' });

    expect(result.data).toEqual({ email: 'ann@example.com' });
  });
});

describe('loginSchema', () => {
  const VALID_LOGIN_BODY = {
    email: 'ann@example.com',
    password: 'Password1!',
    rememberMe: true,
  };

  it('cleans the email but not the password', () => {
    const result = loginSchema.safeParse({
      email: ' Ann@Example.com ',
      password: ' Password1! ',
      rememberMe: false,
    });

    // The password goes to Cognito exactly as it was typed. If we changed it, Ann could type
    // something wrong and still get in, or type it right and be refused.
    expect(result.data).toEqual({
      email: 'ann@example.com',
      password: ' Password1! ',
      rememberMe: false,
    });
  });

  it.each(['weak', 'x'.repeat(256)])(
    'accepts a password that breaks the rules for a new one (%s)',
    (password) => {
      const result = loginSchema.safeParse({ ...VALID_LOGIN_BODY, password });

      // Those rules can become stricter one day. Users with an older password must still get in.
      expect(result.success).toBe(true);
    },
  );

  it.each([
    { field: 'email', value: 'ann', reason: 'is not an email' },
    { field: 'email', value: undefined, reason: 'is missing' },
    { field: 'password', value: '', reason: 'is empty' },
    { field: 'password', value: 'x'.repeat(257), reason: 'is too long' },
    { field: 'password', value: undefined, reason: 'is missing' },
    // `"false"` is a text, and every text that is not empty counts as true in JavaScript. If we
    // accepted it, a user who did not tick the box would stay logged in for 30 days.
    { field: 'rememberMe', value: 'false', reason: 'is a text' },
    { field: 'rememberMe', value: undefined, reason: 'is missing' },
  ])('refuses a body whose $field $reason', ({ field, value }) => {
    const result = loginSchema.safeParse({
      ...VALID_LOGIN_BODY,
      [field]: value,
    });

    expect(result.error?.issues.map((issue) => issue.path)).toEqual([[field]]);
  });

  it('asks for the password with our own text when it is empty', () => {
    const result = loginSchema.safeParse({ ...VALID_LOGIN_BODY, password: '' });

    expect(result.error?.issues.map((issue) => issue.message)).toEqual([
      'required',
    ]);
  });
});

// The tests above only check that a value is refused. These check that the user reads the text for
// the right rule. With two keys mixed up, someone whose password has no digit would be told to add
// a symbol. In the schema the texts are only keys; `libs/http` tests how they become sentences.
describe('the text for a broken rule', () => {
  it.each([
    { field: 'password', value: 'Passw1!', key: 'password.tooShort' },
    { field: 'password', value: 'password1!', key: 'password.uppercase' },
    { field: 'password', value: 'PASSWORD1!', key: 'password.lowercase' },
    { field: 'password', value: 'Password!!', key: 'password.digit' },
    { field: 'password', value: 'Password11', key: 'password.symbol' },
    { field: 'password', value: ' Password1!', key: 'password.outerSpaces' },
    { field: 'givenName', value: '   ', key: 'required' },
    { field: 'familyName', value: 'Ann\nLee', key: 'name.controlCharacters' },
  ])('is $key for $field "$value"', ({ field, value, key }) => {
    const result = registerSchema.safeParse({
      ...VALID_REGISTER_BODY,
      [field]: value,
    });

    expect(result.error?.issues.map((issue) => issue.message)).toEqual([key]);
  });

  it('does not ask for removing spaces when the password is empty', () => {
    const result = registerSchema.safeParse({
      ...VALID_REGISTER_BODY,
      password: '',
    });

    // Every other rule is broken, and the user should read about those.
    expect(result.error?.issues.map((issue) => issue.message)).toEqual([
      'password.tooShort',
      'password.uppercase',
      'password.lowercase',
      'password.digit',
      'password.symbol',
    ]);
  });

  it('is confirmationCode.format for a code that is not six digits', () => {
    const result = confirmSchema.safeParse({
      email: 'ann@example.com',
      confirmationCode: '12345',
    });

    expect(result.error?.issues.map((issue) => issue.message)).toEqual([
      'confirmationCode.format',
    ]);
  });
});

describe('unknown fields', () => {
  it.each([
    {
      name: 'registerSchema',
      schema: registerSchema,
      body: VALID_REGISTER_BODY,
    },
    {
      name: 'confirmSchema',
      schema: confirmSchema,
      body: { email: 'ann@example.com', confirmationCode: '123456' },
    },
    {
      name: 'resendCodeSchema',
      schema: resendCodeSchema,
      body: { email: 'ann@example.com' },
    },
    {
      name: 'loginSchema',
      schema: loginSchema,
      body: {
        email: 'ann@example.com',
        password: 'Password1!',
        rememberMe: true,
      },
    },
  ])('are refused by $name', ({ schema, body }) => {
    const result = schema.safeParse({ ...body, role: 'admin' });

    // Someone tries to make themselves an admin. A plain `z.object` would drop the field without a
    // word, and nobody would see the attempt. The code is checked, so the test can't pass because
    // of another mistake in the body.
    expect(result.error?.issues.map((issue) => issue.code)).toEqual([
      'unrecognized_keys',
    ]);
  });
});
