// Sends requests to the gateway. In Angular: `HttpClient` with an interceptor.

import { getLanguage, t } from './i18n.js';

const CSRF_COOKIE = '__Host-csrf';

let onSessionEnded = () => {};

export function setSessionEndedHandler(handler) {
  onSessionEnded = handler;
}

/** Read again for every request: a login in another tab changes it. */
export function readCsrfToken() {
  const prefix = `${CSRF_COOKIE}=`;
  return document.cookie
    .split('; ')
    .find((cookie) => cookie.startsWith(prefix))
    ?.slice(prefix.length);
}

export function deleteCsrfCookie() {
  document.cookie = `${CSRF_COOKIE}=; Max-Age=0; Path=/; Secure; SameSite=Lax`;
}

/** Never throws. `status` is 0 if no answer came at all. */
async function send(method, path, body) {
  const csrfToken = method === 'GET' ? undefined : readCsrfToken();
  try {
    const response = await fetch(`/api/v1${path}`, {
      method,
      headers: {
        'Accept-Language': getLanguage(),
        ...(body && { 'Content-Type': 'application/json' }),
        ...(csrfToken && { 'X-CSRF-Token': csrfToken }),
      },
      body: body && JSON.stringify(body),
      // The browser finishes the request even if the tab is closed right after a logout.
      keepalive: true,
    });
    const isJson = response.headers.get('Content-Type')?.includes('json');
    return {
      ok: response.ok,
      status: response.status,
      retryAfter: response.headers.get('Retry-After'),
      body: isJson ? await response.json() : undefined,
    };
  } catch {
    return { ok: false, status: 0 };
  }
}

export async function request(method, path, body) {
  const answer = await send(method, path, body);

  if (answer.body?.code === 'AUTH_SESSION_INVALIDATED') {
    onSessionEnded();
    // The 401 has cleared the cookies, so the same read works now, as a guest. A write is not
    // repeated: the user must decide that.
    if (method === 'GET') {
      return send(method, path, body);
    }
  }
  return answer;
}

/** Not the user's mistake: trying again later can help. */
export const isOutage = ({ status }) => status === 0 || status >= 500;

/** A text for the user when a request has failed. */
export function describeError(answer) {
  if (isOutage(answer)) {
    return t("We can't reach the server right now. Please try again.");
  }
  const text = answer.body?.title ?? t('Something went wrong.');
  return answer.retryAfter
    ? `${text} ${t('(try again in {seconds} s)', { seconds: answer.retryAfter })}`
    : text;
}
