// The pages. In Angular: one component each.

import { describeError, isOutage, request } from './api.js';
import { login, logout } from './auth.js';
import { navigate, readAddress, rememberSearch } from './router.js';
import {
  createAvatar,
  createForm,
  h,
  openRetryDialog,
  showToast,
} from './ui.js';
import { inAllLanguages, t } from './i18n.js';

// The email goes along from sign up to the code and to the login, so nobody types it three times.
let knownEmail = '';

const POSTS = [
  ['Cookies that nobody can steal', 'Security', 6, 'dawn'],
  ['A session is just a key in Redis', 'Backend', 8, 'reef'],
  ['What a heartbeat is good for', 'Frontend', 4, 'moss'],
  ['When the cache is down', 'Operations', 7, 'dusk'],
  ['Two tabs, one login', 'Frontend', 5, 'moss'],
  ['Why every logout has an order', 'Security', 9, 'dawn'],
];

const createPostCard = ([title, topic, minutes, cover], index) =>
  h(
    'article',
    { class: 'post', style: `--index: ${index}` },
    h('div', { class: `cover ${cover}`, 'aria-hidden': 'true' }),
    h(
      'div',
      { class: 'post-text' },
      h(
        'p',
        { class: 'meta' },
        `${t(topic)} · ${t('{minutes} min', { minutes })}`,
      ),
      h('h3', {}, t(title)),
    ),
  );

export const TOPICS = [
  [
    'Security',
    'Cookies, logins and the attacks they have to survive.',
    'shield',
  ],
  [
    'Backend',
    'Sessions, queues and caches, explained by using them.',
    'layers',
  ],
  ['Frontend', 'Tabs, guards and pages that never jump.', 'window'],
  ['Operations', 'What happens when a part of the system is down.', 'pulse'],
];

export const createTopicLink = (topic, props, ...children) =>
  h(
    'a',
    { ...props, href: `#/blog?${new URLSearchParams({ search: t(topic) })}` },
    ...children,
  );

/** `onInput` is for the blog page, which searches while the user types. */
function createSearch({ value = '', onInput }) {
  const input = h('input', {
    name: 'search',
    type: 'search',
    value,
    placeholder: t('What would you like to read about?'),
    'aria-label': t('Search'),
  });
  const form = h(
    'form',
    { class: 'search', role: 'search' },
    input,
    h('button', { class: 'primary' }, t('Search')),
  );
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const search = input.value.trim();
    navigate(search ? `/blog?${new URLSearchParams({ search })}` : '/blog');
  });
  if (onInput) {
    input.addEventListener('input', () => onInput(input.value.trim()));
  }
  return form;
}

// `h` creates HTML elements only, and an <svg> needs its own namespace.
const createIcon = (name) => {
  const span = h('span', { class: `badge ${name}`, 'aria-hidden': 'true' });
  span.innerHTML = `<svg class="icon"><use href="#icon-${name}" /></svg>`;
  return span;
};

function renderHome() {
  const hero = h(
    'section',
    { class: 'hero' },
    h('h1', {}, t('Notes from the'), h('em', {}, t('quiet side of the web'))),
    createSearch({}),
  );
  // The page below starts with a wave, which cuts into the picture.
  hero.insertAdjacentHTML(
    'beforeend',
    `<svg class="wave" viewBox="0 0 1440 200" preserveAspectRatio="none" aria-hidden="true">
      <path class="wave-line" d="M0 92C190 22 400 30 690 104S1210 178 1440 22" />
      <path d="M0 112C190 42 400 50 690 124S1210 198 1440 42V201H0Z" />
    </svg>`,
  );

  return h(
    'div',
    { class: 'home' },
    hero,
    h(
      'section',
      { class: 'centered' },
      h('h2', {}, t('Small stories about the parts nobody sees')),
      h(
        'p',
        { class: 'lead' },
        t('Four topics, short posts, and always the reason behind the code.'),
      ),
    ),
    h(
      'div',
      { class: 'topics' },
      ...TOPICS.map(([title, text, icon]) =>
        createTopicLink(
          title,
          { class: 'topic' },
          createIcon(icon),
          h('div', {}, h('h3', {}, t(title)), h('p', {}, t(text))),
        ),
      ),
    ),
    h('h2', { class: 'section-title' }, t('Fresh ink')),
    h('div', { class: 'posts' }, ...POSTS.slice(0, 3).map(createPostCard)),
  );
}

function renderBlog() {
  const results = h('div', { role: 'status' });
  const show = (search) => {
    const words = search.toLowerCase().split(/\s+/);
    const found = POSTS.filter(([title, topic]) => {
      const text = `${inAllLanguages(title)} ${inAllLanguages(topic)}`;
      return words.every((word) => text.toLowerCase().includes(word));
    });
    results.replaceChildren(
      found.length > 0
        ? h('div', { class: 'posts' }, ...found.map(createPostCard))
        : h(
            'div',
            { class: 'nothing' },
            h('p', {}, t('Nothing found for “{search}”.', { search })),
            h(
              'a',
              { class: 'button quiet', href: '#/blog' },
              t('Show all posts'),
            ),
          ),
    );
  };

  const { search } = readAddress();
  show(search);
  return h(
    'div',
    { class: 'page' },
    h('h1', {}, t('Blog')),
    h(
      'p',
      { class: 'lead' },
      t('Placeholders for now. The real posts arrive with milestone 7.'),
    ),
    createSearch({
      value: search,
      onInput: (typed) => {
        show(typed);
        rememberSearch(typed);
      },
    }),
    results,
  );
}

/** The frame around every form: the art on one side, the form on the other. */
const createFormPage = ({ title, text, form, footer }) =>
  h(
    'div',
    { class: 'form-page' },
    h(
      'div',
      { class: 'form-art', 'aria-hidden': 'true' },
      h('div', { class: 'art' }, h('i'), h('i'), h('i'), h('i')),
    ),
    h(
      'div',
      { class: 'form-side' },
      h('h1', {}, title),
      h('p', {}, text),
      form,
      h('p', { class: 'form-footer' }, ...footer),
    ),
  );

const emailField = () => ({
  name: 'email',
  label: t('Email'),
  type: 'email',
  autocomplete: 'username',
  value: knownEmail,
});

const renderLogin = () =>
  createFormPage({
    title: t('Welcome back'),
    text: t('Log in to write comments and keep your place.'),
    form: createForm({
      fields: [
        emailField(),
        {
          name: 'password',
          label: t('Password'),
          type: 'password',
          autocomplete: 'current-password',
        },
        { name: 'rememberMe', label: t('Remember me'), type: 'checkbox' },
      ],
      submitLabel: t('Log in'),
      // No `onSuccess`: the guard sees the new user and leaves this page.
      send: login,
    }),
    footer: [
      t('New here?'),
      ' ',
      h('a', { href: '#/signup' }, t('Create an account')),
      h('br'),
      t('Waiting for a code?'),
      ' ',
      h('a', { href: '#/confirm' }, t('Confirm your email')),
    ],
  });

const renderSignup = () =>
  createFormPage({
    title: t('Create your account'),
    text: t('It takes a minute. We send you a code to confirm your email.'),
    form: createForm({
      fields: [
        {
          name: 'givenName',
          label: t('First name'),
          autocomplete: 'given-name',
        },
        {
          name: 'familyName',
          label: t('Last name'),
          autocomplete: 'family-name',
        },
        emailField(),
        {
          name: 'password',
          label: t('Password'),
          type: 'password',
          autocomplete: 'new-password',
        },
      ],
      submitLabel: t('Sign up'),
      send: (input) => request('POST', '/auth/register', input),
      onSuccess: ({ email }) => {
        knownEmail = email.trim();
        navigate('/confirm');
      },
    }),
    footer: [
      t('Already have an account?'),
      ' ',
      h('a', { href: '#/login' }, t('Log in')),
    ],
  });

function renderConfirm() {
  const form = createForm({
    fields: [
      emailField(),
      {
        name: 'confirmationCode',
        label: t('6-digit code'),
        inputmode: 'numeric',
        autocomplete: 'one-time-code',
      },
    ],
    submitLabel: t('Confirm'),
    send: (input) => request('POST', '/auth/confirm', input),
    onSuccess: ({ email }) => {
      knownEmail = email.trim();
      showToast(t('Your email is confirmed. You can log in now.'));
      navigate('/login');
    },
  });

  async function resend() {
    const email = form.elements.email.value;
    const answer = await request('POST', '/auth/resend-code', { email });
    if (isOutage(answer)) {
      openRetryDialog(answer, resend);
    } else {
      showToast(
        answer.ok
          ? t('If this address waits for a code, a new one is on its way.')
          : (answer.body?.errors?.[0]?.detail ?? describeError(answer)),
      );
    }
  }

  return createFormPage({
    title: t('Check your email'),
    // Not "we have sent": the gateway never tells whether an address is already registered.
    text: t(
      'If this address can be registered, a 6-digit code is waiting in its inbox.',
    ),
    form,
    footer: [
      t('Nothing there?'),
      ' ',
      h(
        'button',
        { type: 'button', class: 'link', onclick: resend },
        t('Send again'),
      ),
      h('br'),
      t('Local demo: read it in'),
      ' ',
      h(
        'a',
        { href: 'http://localhost:8025', target: '_blank', rel: 'noopener' },
        'Mailpit',
      ),
    ],
  });
}

function renderAccount({ status, user }) {
  if (!user) {
    return h(
      'div',
      { class: 'page narrow' },
      h('h1', {}, t('Account')),
      h(
        'p',
        { class: 'notice' },
        t("We can't load this right now. We keep trying."),
      ),
    );
  }

  return h(
    'div',
    { class: 'page narrow' },
    status === 'unknown' &&
      h(
        'p',
        { class: 'notice', role: 'status' },
        t("We can't reach the server right now. We keep trying."),
      ),
    h(
      'section',
      { class: 'profile' },
      h('div', { class: 'profile-band', 'aria-hidden': 'true' }),
      createAvatar(user, 'large'),
      h('h1', {}, `${user.givenName} ${user.familyName}`),
      h('p', { class: 'meta' }, user.email),
      h(
        'dl',
        {},
        h('dt', {}, t('Role')),
        h('dd', {}, user.role === 'admin' ? t('Admin') : t('Reader')),
        h('dt', {}, t('Password')),
        h('dd', {}, t('Changing it comes with the next auth step')),
      ),
      h(
        'button',
        { type: 'button', class: 'primary', onclick: logout },
        t('Log out'),
      ),
    ),
  );
}

const renderNotFound = () =>
  h(
    'div',
    { class: 'page narrow' },
    h('h1', {}, t('This page is blank')),
    h(
      'p',
      { class: 'lead' },
      t('Nothing is written at {path}.', { path: readAddress().path }),
    ),
    h('a', { class: 'button primary', href: '#/' }, t('Go home')),
  );

export const routes = {
  '/': { title: 'Home', render: renderHome },
  '/blog': { title: 'Blog', render: renderBlog },
  '/login': { title: 'Log in', guard: 'guest', render: renderLogin },
  '/signup': { title: 'Sign up', guard: 'guest', render: renderSignup },
  '/confirm': { title: 'Confirm', guard: 'guest', render: renderConfirm },
  '/account': { title: 'Account', guard: 'user', render: renderAccount },
  notFound: { title: 'Not found', render: renderNotFound },
};
