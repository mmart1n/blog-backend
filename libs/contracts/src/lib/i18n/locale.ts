import { z } from 'zod';

/**
 * The languages the product speaks: in error messages now, later in emails (from the `locale`
 * stored on the user's profile) and in the FE's UI.
 *
 * Adding one here is the first step to supporting it. Every table typed as
 * `Record<Locale, ...>` (the error titles, for example) then fails the build until it has the new
 * language, so no message can be forgotten.
 */
export const localeSchema = z.enum(['en', 'bg']);

/**
 * Type and constant with the same name, the same pattern as `ErrorCode`: `Locale` the type is
 * `'en' | 'bg'`, `Locale.bg` the constant.
 */
export type Locale = z.infer<typeof localeSchema>;

export const Locale = localeSchema.enum;

/**
 * What a client gets when it asks for no language, or only for ones we do not have
 * (`Accept-Language: fr`). English, because it is the language most visitors can read.
 */
export const DEFAULT_LOCALE: Locale = Locale.en;

/**
 * The same languages as a list, `['en', 'bg']`, for code that needs to go through them all:
 * language negotiation (`req.acceptsLanguages(...SUPPORTED_LOCALES)`) and tests.
 * Taken from the schema, so the list is still written only once.
 */
export const SUPPORTED_LOCALES = localeSchema.options;
