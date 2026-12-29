import { z } from 'zod';
import type { Locale } from '@blog/contracts';

/**
 * zod's built-in messages for each of our languages. zod 4 ships them (Bulgarian included), so we
 * write our own only where zod's would not help a user (`validation-texts.ts`).
 *
 * Each `localeError` is an "error map": the function zod calls to turn a problem into a sentence.
 * `parseRequest` passes the one for the request's language to each parse. `z.config()` would set
 * it for the whole process, and requests in different languages run at the same time.
 *
 * `Record<Locale, ...>`: a new language fails the build here until it has zod messages too.
 */
export const ZOD_ERROR_MAPS: Record<Locale, z.core.$ZodErrorMap> = {
  en: z.locales.en().localeError,
  bg: z.locales.bg().localeError,
};
