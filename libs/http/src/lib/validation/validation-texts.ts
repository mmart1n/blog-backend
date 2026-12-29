import type { Locale } from '@blog/contracts';

// Our own texts for broken rules, where zod's would not help a user. For a password without a
// capital letter, zod says "Invalid string: must match pattern /[A-Z]/".
//
// Everything without a text here keeps zod's own, which is translated too (`zod-locales.ts`).

const EN = {
  required: 'This field is required',
  'password.tooShort': 'Use at least 8 characters',
  'password.uppercase': 'Add an uppercase letter (A-Z)',
  'password.lowercase': 'Add a lowercase letter (a-z)',
  'password.digit': 'Add a digit',
  'password.symbol': 'Add a symbol, for example ! or ?',
  'password.outerSpaces': 'Remove the spaces at the start and end',
  'name.controlCharacters': 'Remove line breaks and other invisible characters',
  'confirmationCode.format': 'Enter the 6 digits from the email',
};

/** `'required' | 'password.tooShort' | ...`, read from the English texts above. */
export type ValidationTextKey = keyof typeof EN;

// The type makes sure that the languages have the same keys. A text that is missing here, or one
// that English doesn't have, fails the build. So does a new language without texts.
const VALIDATION_TEXTS: Record<Locale, Record<ValidationTextKey, string>> = {
  en: EN,
  bg: {
    required: 'Полето е задължително',
    'password.tooShort': 'Използвайте поне 8 символа',
    // "Latin", because `Парола1!` does have a capital letter, but Cognito only counts A-Z.
    'password.uppercase': 'Добавете главна латинска буква (A-Z)',
    'password.lowercase': 'Добавете малка латинска буква (a-z)',
    'password.digit': 'Добавете цифра',
    'password.symbol': 'Добавете специален символ, например ! или ?',
    'password.outerSpaces': 'Премахнете интервалите в началото и в края',
    'name.controlCharacters':
      'Премахнете новите редове и другите невидими символи',
    'confirmationCode.format': 'Въведете шестте цифри от имейла',
  },
};

/**
 * Names one of our texts in a schema:
 *
 *   z.string().regex(/[A-Z]/, validationText('password.uppercase'))
 */
// Why not write the text itself there? A schema is created once, when the service starts, and
// nobody knows the language of a request yet. zod also prefers a text from the schema to the
// translated one, so it would be English for everyone. So the schema only holds the key, and
// `parseRequest` replaces it with the text once it knows the language.
//
// The function returns what it gets. It is there for its type: `'password.upercase'` doesn't
// compile. As a plain string it would, and the user would read "password.upercase" on the page.
export function validationText(key: ValidationTextKey): ValidationTextKey {
  return key;
}

/** The text to send for a zod message: our own if the message is one of our keys. */
export function translateMessage(message: string, locale: Locale): string {
  if (isValidationTextKey(message)) {
    return VALIDATION_TEXTS[locale][message];
  }

  // zod wrote this one itself, already in the right language.
  return message;
}

/** `true` if the message is one of our keys and not a sentence from zod. */
// `Object.hasOwn` only finds the keys that we wrote in the table. The shorter `message in EN` would
// also find things that JavaScript gives to every object, such as the function `toString`. For the
// message `toString` it would say "yes, that is one of our keys", although we have no such text.
function isValidationTextKey(message: string): message is ValidationTextKey {
  return Object.hasOwn(EN, message);
}
