// Who is logged in, in this tab and in all others. In Angular: a service with a signal.
//
// status: 'guest'    nobody is logged in
//         'user'     the gateway has confirmed `user`
//         'unknown'  there is a csrf cookie, but no answer from the gateway yet. `user` is the saved
//                    one then, or `null`. Only for showing it, never a permission.

import {
  deleteCsrfCookie,
  readCsrfToken,
  request,
  setSessionEndedHandler,
} from './api.js';

const USER_KEY = 'demo-user';
const INTERVAL_KEY = 'demo-heartbeat-ms';
const RETRY_DELAYS_MS = [5_000, 15_000, 30_000];
const HOUR_MS = 3_600_000;

const channel = new BroadcastChannel('auth');
const listeners = [];

let state = readSavedState();
// Goes up with every change, so that a slow answer can't overwrite something newer.
let version = 0;
let csrfTokenOfUser;
let isFirstCheckDone = false;
let retryTimer;
let retries = 0;
let lastHeartbeatAt = 0;
let nextHeartbeatAt = 0;

function readSavedState() {
  // No csrf cookie: logged out, or the browser was closed without "remember me".
  if (!readCsrfToken()) {
    localStorage.removeItem(USER_KEY);
    return { status: 'guest', user: null };
  }
  try {
    const user = JSON.parse(localStorage.getItem(USER_KEY));
    return { status: 'unknown', user };
  } catch {
    return { status: 'unknown', user: null };
  }
}

export const getState = () => state;
export const isChecked = () => isFirstCheckDone;
export const getLastHeartbeat = () => lastHeartbeatAt;
export const getHeartbeatInterval = () =>
  Number(localStorage.getItem(INTERVAL_KEY) ?? HOUR_MS);

/** `listener(reason)`: the reason is 'ended' if the session ended without a logout. */
export function onChange(listener) {
  listeners.push(listener);
}

function notify(reason) {
  for (const listener of listeners) {
    listener(reason);
  }
}

function setState(status, user = null, reason) {
  state = { status, user };
  version += 1;
  csrfTokenOfUser = user ? readCsrfToken() : undefined;
  if (user) {
    localStorage.setItem(USER_KEY, JSON.stringify(user));
  } else {
    localStorage.removeItem(USER_KEY);
  }
  if (status !== 'unknown') {
    clearTimeout(retryTimer);
    retries = 0;
  }
  notify(reason);
}

/** `user-info`, a login and a heartbeat all extend the session, so the next one can wait. */
function markExtended(at) {
  lastHeartbeatAt = at;
  nextHeartbeatAt = at + getHeartbeatInterval();
}

export function setHeartbeatInterval(ms) {
  localStorage.setItem(INTERVAL_KEY, String(ms));
  nextHeartbeatAt = lastHeartbeatAt + ms;
  notify();
}

// The setting is the same in all tabs. `storage` only fires in the other ones.
addEventListener('storage', ({ key }) => {
  if (key === INTERVAL_KEY) {
    nextHeartbeatAt = lastHeartbeatAt + getHeartbeatInterval();
    notify();
  }
});

function showUser(user) {
  const at = Date.now();
  markExtended(at);
  setState('user', user);
  // Only the user object, never a password or a token.
  channel.postMessage({ type: 'user', user, at });
}

function endSession() {
  // Two requests can get the 401 at the same time, but the dialog must come only once. And it only
  // makes sense for someone who was shown as logged in.
  if (state.user) {
    setState('guest', null, 'ended');
    channel.postMessage({ type: 'ended' });
  } else if (state.status !== 'guest') {
    setState('guest');
  }
}
setSessionEndedHandler(endSession);

channel.addEventListener('message', ({ data }) => {
  if (data.type === 'user') {
    markExtended(data.at);
    setState('user', data.user);
  } else if (data.type === 'guest') {
    setState('guest');
  } else if (data.type === 'ended' && state.user) {
    setState('guest', null, 'ended');
  } else if (data.type === 'heartbeat') {
    markExtended(data.at);
    notify();
  }
});

/** Asks the gateway who is logged in. */
async function checkUser() {
  clearTimeout(retryTimer);
  const versionBefore = version;
  const { ok, body } = await request('GET', '/auth/user-info');
  isFirstCheckDone = true;
  if (version !== versionBefore) {
    return;
  }

  if (ok && body.user) {
    showUser(body.user);
  } else if (ok) {
    endSession();
    notify();
  } else if (!readCsrfToken()) {
    setState('guest');
  } else {
    // An outage is no logout: keep the user on the page, and ask again later.
    if (state.status === 'unknown') {
      const delay = RETRY_DELAYS_MS[Math.min(retries, 2)];
      retries += 1;
      retryTimer = setTimeout(checkUser, delay);
    }
    notify();
  }
}

export async function login(input) {
  const answer = await request('POST', '/auth/login', input);
  if (answer.ok) {
    showUser(answer.body.user);
  }
  return answer;
}

export async function logout() {
  // The cookie first: without it, the login is over, even if the request never arrives.
  deleteCsrfCookie();
  setState('guest');
  channel.postMessage({ type: 'guest' });
  await request('POST', '/auth/logout');
}

export async function sendHeartbeat() {
  const at = Date.now();
  const lastBefore = lastHeartbeatAt;
  // Before the request, so that the next mouse move doesn't send another one.
  markExtended(at);
  const versionBefore = version;
  const answer = await request('POST', '/auth/heartbeat');

  if (answer.ok) {
    channel.postMessage({ type: 'heartbeat', at });
  } else if (version === versionBefore) {
    lastHeartbeatAt = lastBefore;
    nextHeartbeatAt = at + Math.min(30_000, getHeartbeatInterval());
    if (answer.body?.code === 'AUTH_REQUIRED') {
      // Both cookies are gone, for example deleted by hand.
      endSession();
    } else if (answer.body?.code === 'CSRF_TOKEN_INVALID') {
      await checkUser();
    }
  }
  notify();
  return answer;
}

// Runs for every mouse move, so it only compares two numbers.
function onActivity() {
  if (state.status === 'user' && Date.now() >= nextHeartbeatAt) {
    sendHeartbeat();
  }
}

export function startAuth() {
  // `capture`: a scroll inside a box doesn't reach the document otherwise.
  // `passive`: tells the browser that we never stop the scrolling, so it needn't wait for us.
  const options = { capture: true, passive: true };
  for (const name of [
    'mousemove',
    'mousedown',
    'keydown',
    'touchstart',
    'scroll',
  ]) {
    document.addEventListener(name, onActivity, options);
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') {
      return;
    }
    // The cookie has changed, and no message told us: for example, someone has logged in or out on
    // the old test page.
    if (state.status === 'unknown' || readCsrfToken() !== csrfTokenOfUser) {
      checkUser();
    } else {
      onActivity();
    }
  });

  // Back button: the browser can show the page as it was, with a user who has logged out since.
  addEventListener('pageshow', ({ persisted }) => {
    if (persisted) {
      checkUser();
    }
  });

  // Also without a csrf cookie: JavaScript can't see a `__Host-sid` that an offline logout has left,
  // and this request ends that session.
  checkUser();
}
