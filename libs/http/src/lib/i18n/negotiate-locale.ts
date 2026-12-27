import type { Request } from 'express';
import {
  DEFAULT_LOCALE,
  SUPPORTED_LOCALES,
  type Locale,
} from '@blog/contracts';

/**
 * Picks the language to answer in, from the request's `Accept-Language` header.
 *
 * The header is a ranked list, for example `bg-BG, bg;q=0.9, en;q=0.8`: `q` is a weight from 0 to
 * 1 (1 when left out), and the best-weighted language we support wins, wherever it is in the list.
 * `req.acceptsLanguages()` (Express, built on the `negotiator` package) does the matching. That is
 * what we want instead of a hand-written `header.split(',')[0]`, which gets these cases wrong:
 * - weights: `en;q=0.2, bg;q=0.9` must give `bg`, even though `en` comes first;
 * - regions: `bg-BG` must match our `bg`;
 * - `q=0`, which means "never this one";
 * - `*`, which means "anything".
 *
 * Cases worth knowing:
 * - No header at all counts as "anything is fine", and Express returns the FIRST supported
 *   locale. That is why `en` must stay first in `localeSchema`.
 * - Only unsupported languages (`fr`) return `false`, and we fall back to `DEFAULT_LOCALE`.
 *
 * The FE sets this header to the language its UI shows, on every API call, so an English page
 * gets English errors even in a browser set to Bulgarian (see docs/errors.md).
 */
export function negotiateLocale(req: Request): Locale {
  const match = req.acceptsLanguages(...SUPPORTED_LOCALES);

  // `acceptsLanguages` is typed `string | false`, so TypeScript cannot know the result is one of
  // ours. Looking it up in the list gives a real `Locale` without a cast: a cast (`as Locale`)
  // would only silence the compiler, and a wrong value would then travel on unnoticed.
  return SUPPORTED_LOCALES.find((locale) => locale === match) ?? DEFAULT_LOCALE;
}
