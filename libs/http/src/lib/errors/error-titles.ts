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
    UNSUPPORTED_CONTENT_ENCODING: 'Unsupported content encoding',
    UNSUPPORTED_CHARSET: 'Unsupported character set',
    BAD_REQUEST: 'Request body could not be read',
    MALFORMED_URL: 'Malformed URL',
    ORIGIN_NOT_ALLOWED: 'Origin not allowed',
    RATE_LIMITED: 'Too many requests',
    RATE_LIMIT_UNAVAILABLE: 'Rate limiting temporarily unavailable',
    AUTH_CODE_INVALID: 'Wrong or expired code',
    AUTH_UNAVAILABLE: 'Account service temporarily unavailable',
    AUTH_CREDENTIALS_INVALID: 'Wrong email or password, or email not confirmed',
    AUTH_SESSION_INVALIDATED: 'Your session has ended',
    CSRF_TOKEN_INVALID: 'Missing or wrong CSRF token',
    AUTH_REQUIRED: 'Login required',
    AUTH_ROLE_REQUIRED: 'You are not allowed to do this',
  },
  bg: {
    ROUTE_NOT_FOUND: 'Адресът не е намерен',
    INTERNAL_ERROR: 'Вътрешна грешка на сървъра',
    VALIDATION_FAILED: 'Невалидна заявка',
    MALFORMED_JSON: 'Невалиден JSON',
    PAYLOAD_TOO_LARGE: 'Тялото на заявката е твърде голямо',
    UNSUPPORTED_CONTENT_ENCODING: 'Неподдържано кодиране на съдържанието',
    UNSUPPORTED_CHARSET: 'Неподдържан набор от символи',
    BAD_REQUEST: 'Тялото на заявката не може да бъде прочетено',
    MALFORMED_URL: 'Невалиден адрес',
    ORIGIN_NOT_ALLOWED: 'Неразрешен произход на заявката',
    RATE_LIMITED: 'Твърде много заявки',
    RATE_LIMIT_UNAVAILABLE: 'Ограничението на заявките временно не работи',
    AUTH_CODE_INVALID: 'Грешен или изтекъл код',
    AUTH_UNAVAILABLE: 'Услугата за акаунти временно не работи',
    AUTH_CREDENTIALS_INVALID: 'Грешен имейл или парола, или непотвърден имейл',
    AUTH_SESSION_INVALIDATED: 'Сесията ви е приключила',
    CSRF_TOKEN_INVALID: 'Липсващ или грешен CSRF токен',
    AUTH_REQUIRED: 'Необходимо е да влезете в профила си',
    AUTH_ROLE_REQUIRED: 'Нямате права за това действие',
  },
};
