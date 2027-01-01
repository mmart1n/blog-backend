import {
  getHeartbeatInterval,
  getLastHeartbeat,
  getState,
  onChange,
  sendHeartbeat,
  setHeartbeatInterval,
  startAuth,
} from './auth.js';
import { isOutage } from './api.js';
import { getLanguage, onLanguageChange, setLanguage, t } from './i18n.js';
import { createTopicLink, routes, TOPICS } from './pages.js';
import { navigate, readAddress, startRouter } from './router.js';
import {
  closeDialog,
  createAvatar,
  h,
  openDialog,
  openRetryDialog,
} from './ui.js';

const byId = (id) => document.getElementById(id);

// The right side of the header. Its size is fixed in the CSS, so a change moves nothing else.
function updateHeader() {
  const { status, user } = getState();
  byId('sidebarSignup').hidden = status !== 'guest';
  byId('auth').replaceChildren(
    ...(status === 'guest'
      ? [
          h('a', { href: '#/login', class: 'button quiet' }, t('Log in')),
          h(
            'a',
            { href: '#/signup', class: 'button primary signup' },
            t('Sign up'),
          ),
        ]
      : [
          h(
            'a',
            {
              href: '#/account',
              class: 'account-link',
              'aria-label': user
                ? t('Account of {name}', {
                    name: `${user.givenName} ${user.familyName}`,
                  })
                : t('Account'),
            },
            createAvatar(user),
          ),
        ]),
  );
}

function updateFooter() {
  const isGuest = getState().status === 'guest';
  const footer = byId('footer');
  // Drawn again only if something is different, or a link would lose the focus for nothing.
  const key = `${getLanguage()} ${isGuest}`;
  if (footer.dataset.key === key) {
    return;
  }
  footer.dataset.key = key;

  const link = (href, text) => h('a', { href }, text);
  const column = (title, ...links) =>
    h(
      'section',
      {},
      h('h2', {}, title),
      h('ul', {}, ...links.map((item) => h('li', {}, item))),
    );
  const toTop = h(
    'button',
    { type: 'button', class: 'link' },
    t('Back to the top'),
  );
  toTop.addEventListener('click', () =>
    scrollTo({ top: 0, behavior: 'smooth' }),
  );

  footer.replaceChildren(
    h(
      'div',
      { class: 'footer-columns' },
      h(
        'section',
        {},
        h('p', { class: 'footer-brand' }, 'Inkwell'),
        h('p', {}, t('Stories about the parts of a website that nobody sees.')),
      ),
      column(
        t('Explore'),
        link('#/', t('Home')),
        link('#/blog', t('Blog')),
        link('/dev/', t('Test page')),
        link('https://github.com/mmart1n/blog-backend', t('Source code')),
      ),
      column(
        t('Topics'),
        ...TOPICS.map(([topic]) => createTopicLink(topic, {}, t(topic))),
      ),
      column(
        t('Account'),
        ...(isGuest
          ? [link('#/login', t('Log in')), link('#/signup', t('Sign up'))]
          : [link('#/account', t('Account'))]),
      ),
    ),
    h(
      'div',
      { class: 'footer-end' },
      h('span', {}, t('Only two cookies, and both are for your login.')),
      toTop,
    ),
  );
  footer.insertAdjacentHTML(
    'afterbegin',
    `<svg class="footer-wave" viewBox="0 0 1440 90" preserveAspectRatio="none" aria-hidden="true">
      <path d="M0 52C260 8 480 6 760 40S1240 82 1440 24V91H0Z" />
    </svg>`,
  );
}

function updateDemoTools() {
  byId('demoTools').hidden = getState().status === 'guest';
  const last = getLastHeartbeat();
  byId('lastHeartbeat').textContent = last
    ? new Date(last).toLocaleTimeString(getLanguage())
    : t('not yet');
  for (const input of document.getElementsByName('interval')) {
    input.checked = Number(input.value) === getHeartbeatInterval();
  }
}

function updateLanguageSwitch() {
  for (const input of document.getElementsByName('language')) {
    input.checked = input.value === getLanguage();
  }
}

function openEndedDialog() {
  const { path } = readAddress();
  openDialog({
    kind: 'ended',
    title: t('Your session has ended'),
    text: t('Log in again to go on where you were.'),
    actions: [
      {
        label: t('Log in'),
        run: () => navigate(`/login?returnTo=${path}`),
      },
      { label: t('Continue as guest') },
    ],
  });
}

// Before the router starts: the dialog must read the address before a guard changes it.
onChange((reason) => {
  updateHeader();
  updateFooter();
  updateDemoTools();
  if (reason === 'ended') {
    openEndedDialog();
  } else if (getState().status === 'user') {
    // Logged in again in another tab.
    closeDialog('ended');
  }
});

onLanguageChange(() => {
  updateHeader();
  updateFooter();
  updateDemoTools();
  updateLanguageSwitch();
});

for (const input of document.getElementsByName('language')) {
  input.addEventListener('change', () => setLanguage(input.value));
}

for (const input of document.getElementsByName('interval')) {
  input.addEventListener('change', () =>
    setHeartbeatInterval(Number(input.value)),
  );
}

// The browser opens the sidebar, and closes it with Escape or a click outside. Following a link is up to us.
byId('sidebar').addEventListener('click', ({ target }) => {
  if (target.closest('a') && byId('sidebar').matches(':popover-open')) {
    byId('sidebar').hidePopover();
  }
});

byId('heartbeatNow').addEventListener('click', async function send() {
  const answer = await sendHeartbeat();
  if (isOutage(answer)) {
    openRetryDialog(answer, send);
  }
});

updateHeader();
updateFooter();
updateDemoTools();
updateLanguageSwitch();
startRouter(byId('outlet'), routes);
startAuth();
