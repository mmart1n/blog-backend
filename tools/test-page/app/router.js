// Shows the page for the part of the address after `#`, and runs its guard.

import { getState, isChecked, onChange } from './auth.js';
import { getLanguage, onLanguageChange, t } from './i18n.js';

let routes = {};
let outlet;
let shown;

export function readAddress() {
  const [path, query] = (location.hash.slice(1) || '/').split('?');
  const params = new URLSearchParams(query);
  return {
    path,
    returnTo: params.get('returnTo'),
    search: params.get('search') ?? '',
  };
}

export function navigate(path) {
  location.hash = path;
}

// `replace`: otherwise the back button would lead to the page that redirects again.
function redirect(path) {
  location.replace(`#${path}`);
}

// What the shown page depends on. The same key: nothing new to show.
function createKey() {
  const { path, search } = readAddress();
  const { status, user } = getState();
  return [
    path,
    getLanguage(),
    search,
    ...(routes[path]?.guard === 'user' ? [status, user?.id] : []),
  ].join(' ');
}

/** Puts the search into the address while the user types. The page has already changed itself. */
export function rememberSearch(search) {
  const { path } = readAddress();
  const query = search ? `?${new URLSearchParams({ search })}` : '';
  history.replaceState(null, '', `#${path}${query}`);
  shown = createKey();
}

function update() {
  const { path, returnTo } = readAddress();
  const { status } = getState();
  const route = routes[path] ?? routes.notFound;

  // Guard for logged-in users. During an outage (`unknown`) they stay: nobody has logged them out.
  if (route.guard === 'user' && status === 'guest') {
    // Logged out while on this page: home. Opened as a guest: log in first, then come back.
    redirect(shown?.startsWith(`${path} `) ? '/' : `/login?returnTo=${path}`);
    return;
  }

  if (route.guard === 'guest') {
    if (status === 'user') {
      // Only our own pages, or a link could send the user anywhere after the login.
      redirect(Object.hasOwn(routes, returnTo ?? '') ? returnTo : '/');
      return;
    }
    // Probably logged in: wait for the answer, or the form would flash up for a moment.
    if (status === 'unknown' && !isChecked()) {
      return;
    }
  }

  // Nothing new to show? Drawing the page again would delete what the user has typed.
  const key = createKey();
  if (shown !== key) {
    const isOtherPage = !shown?.startsWith(`${path} `);
    // The same page in another language: what the user has typed moves to the new form.
    const typed =
      shown?.startsWith(`${path} ${getLanguage()} `) || isOtherPage
        ? []
        : [...outlet.querySelectorAll('input')];
    shown = key;
    outlet.replaceChildren(route.render(getState()));
    for (const { name, value, checked } of typed) {
      const input = outlet.querySelector(`input[name="${name}"]`);
      if (input) {
        input.value = value;
        input.checked = checked;
      }
    }
    document.title = `${t(route.title)} · Inkwell`;
    if (isOtherPage) {
      scrollTo(0, 0);
    }
  }

  for (const link of document.querySelectorAll('nav a')) {
    if (link.hash === `#${path}`) {
      link.setAttribute('aria-current', 'page');
    } else {
      link.removeAttribute('aria-current');
    }
  }
}

export function startRouter(element, table) {
  outlet = element;
  routes = table;
  addEventListener('hashchange', update);
  onChange(update);
  onLanguageChange(update);
  update();
}
