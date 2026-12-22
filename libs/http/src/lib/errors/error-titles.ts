import type { ErrorCode, Locale } from '@blog/contracts';

/**
 * The short, human-readable summary of each code (the `title` field of problem+json), in every
 * supported language.
 *
 * The type does the bookkeeping a message extractor would do elsewhere: add a code to
 * `errorCodeSchema` or a language to `localeSchema`, and the build fails here until every
 * language has a title for every code. Remove one, and the leftover entry fails the build too.
 *
 * These are a fallback for API clients (Swagger, curl). The FE shows its own text per `code`,
 * translated with the rest of its UI.
 */
export const ERROR_TITLES: Record<Locale, Record<ErrorCode, string>> = {
  en: {
    ROUTE_NOT_FOUND: 'Route not found',
    INTERNAL_ERROR: 'Internal server error',
    VALIDATION_FAILED: 'Invalid request',
    MALFORMED_JSON: 'Malformed JSON',
    PAYLOAD_TOO_LARGE: 'Request body too large',
    ORIGIN_NOT_ALLOWED: 'Origin not allowed',
    RATE_LIMITED: 'Too many requests',
    RATE_LIMIT_UNAVAILABLE: 'Rate limiting temporarily unavailable',
  },
  bg: {
    ROUTE_NOT_FOUND: 'Адресът не е намерен',
    INTERNAL_ERROR: 'Вътрешна грешка на сървъра',
    VALIDATION_FAILED: 'Невалидна заявка',
    MALFORMED_JSON: 'Невалиден JSON',
    PAYLOAD_TOO_LARGE: 'Тялото на заявката е твърде голямо',
    ORIGIN_NOT_ALLOWED: 'Неразрешен произход на заявката',
    RATE_LIMITED: 'Твърде много заявки',
    RATE_LIMIT_UNAVAILABLE: 'Ограничението на заявките временно не работи',
  },
};
