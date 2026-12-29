import { translateMessage, validationText } from './validation-texts.ts';

// That every language has every text is not tested here: TypeScript checks it, and the build fails
// if one is missing.

describe('translateMessage', () => {
  it.each([
    { locale: 'en', text: 'Add a digit' },
    { locale: 'bg', text: 'Добавете цифра' },
  ] as const)('turns a key into our text in $locale', ({ locale, text }) => {
    expect(translateMessage('password.digit', locale)).toBe(text);
  });

  // Most rules have no text of ours. Their message is a finished sentence from zod, and must reach
  // the user as it is.
  it('leaves a sentence from zod unchanged', () => {
    const fromZod = 'Невалиден имейл адрес';

    expect(translateMessage(fromZod, 'bg')).toBe(fromZod);
  });

  // JavaScript gives every object a function called `toString`. If the lookup found it, the answer
  // would be that function instead of a text.
  it('does not take what every JavaScript object has for one of our keys', () => {
    expect(translateMessage('toString', 'en')).toBe('toString');
  });
});

describe('validationText', () => {
  // The schema must hold the key, not a text, because the language is not known yet.
  it('returns the key itself', () => {
    expect(validationText('password.digit')).toBe('password.digit');
  });

  // This one is checked by `npx nx typecheck http`, not by running it. `@ts-expect-error` says "the
  // next line must not compile". If a typo ever did compile, TypeScript would complain here.
  it('does not accept a key that we have no text for', () => {
    // @ts-expect-error: `digt` is a typo.
    validationText('password.digt');
  });
});
