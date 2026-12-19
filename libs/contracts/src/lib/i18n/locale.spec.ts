import { DEFAULT_LOCALE, localeSchema, SUPPORTED_LOCALES } from './locale.ts';

describe('Locale', () => {
  it('supports exactly English and Bulgarian', () => {
    // Pins the list: adding or dropping a language must be a deliberate change that also updates
    // this test, not a side effect of an edit somewhere else.
    // `expect(actual).toEqual(expected)`: in that order, a failure reads "expected ['en', 'bg'],
    // received ...", not the other way round.
    expect(SUPPORTED_LOCALES).toEqual(['en', 'bg']);
  });

  it('defaults to English, which is one of the supported locales', () => {
    // "Anything else falls back to English" only works if the fallback is a language we have.
    expect(DEFAULT_LOCALE).toBe('en');
    expect(SUPPORTED_LOCALES).toContain(DEFAULT_LOCALE);
  });

  // Only the bare language is stored or passed around. Negotiation turns `bg-BG` into `bg` first,
  // so a region tag, an unsupported language or an empty value reaching the schema is a bug.
  it.each(['bg-BG', 'de', ''])('rejects %j', (value) => {
    expect(localeSchema.safeParse(value).success).toBe(false);
  });
});
