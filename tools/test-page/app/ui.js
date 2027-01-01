// Small building blocks for the pages.

import { describeError, isOutage } from './api.js';
import { t } from './i18n.js';

/** `h('a', { href: '#/' }, 'Home')`. Texts never become HTML, so nobody can inject a script. */
export function h(tag, props = {}, ...children) {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (name.startsWith('on')) {
      element.addEventListener(name.slice(2), value);
    } else if (value !== undefined && value !== false) {
      element.setAttribute(name, value === true ? '' : value);
    }
  }
  element.append(...children.filter((child) => child));
  return element;
}

export const getInitials = ({ givenName, familyName }) =>
  // `[...name]` and not `name[0]`: that would cut some letters in half.
  [givenName, familyName].map((name) => [...name][0].toUpperCase()).join('');

export function createAvatar(user, className = '') {
  const avatar = h('span', { class: `avatar ${className}` });
  if (user) {
    avatar.textContent = getInitials(user);
  } else {
    avatar.append(
      document.getElementById('personIcon').content.cloneNode(true),
    );
  }
  return avatar;
}

const dialog = document.getElementById('dialog');

/** Each action is `{ label, run }`. The first one is the main one; Escape only closes. */
export function openDialog({ kind, title, text, actions }) {
  dialog.dataset.kind = kind;
  dialog.replaceChildren(
    h('h2', {}, title),
    h('p', {}, text),
    h(
      'div',
      { class: 'row' },
      ...actions.map(({ label, run }, index) =>
        h(
          'button',
          {
            type: 'button',
            class: index === 0 ? 'primary' : 'quiet',
            onclick: () => {
              dialog.close();
              run?.();
            },
          },
          label,
        ),
      ),
    ),
  );
  if (!dialog.open) {
    dialog.showModal();
  }
}

export function closeDialog(kind) {
  if (dialog.open && dialog.dataset.kind === kind) {
    dialog.close();
  }
}

export function openRetryDialog(answer, retry) {
  openDialog({
    kind: 'retry',
    title: t('That did not work'),
    text: describeError(answer),
    actions: [{ label: t('Try again'), run: retry }, { label: t('Close') }],
  });
}

let toastTimer;

export function showToast(text) {
  const toast = document.getElementById('toast');
  toast.textContent = text;
  toast.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('visible'), 4_000);
}

function createField({ name, label, type = 'text', value, ...rest }) {
  const errorId = `${name}-error`;
  if (type === 'checkbox') {
    return h(
      'label',
      { class: 'checkbox' },
      h('input', { name, type }),
      h('span', {}, label),
    );
  }
  return h(
    'div',
    { class: 'field' },
    h('input', {
      id: name,
      name,
      type,
      value,
      placeholder: ' ',
      'aria-describedby': errorId,
      ...rest,
    }),
    h('label', { for: name }, label),
    h('p', { class: 'error', id: errorId }),
  );
}

/** A form that shows the gateway's errors under the right fields. `send` returns the answer. */
export function createForm({ fields, submitLabel, send, onSuccess }) {
  const message = h('p', { class: 'form-error', role: 'alert' });
  const button = h('button', { class: 'primary wide' }, submitLabel);

  const form = h(
    'form',
    // `novalidate`: the texts come from the gateway, in the chosen language.
    { novalidate: true, method: 'post' },
    ...fields.map(createField),
    message,
    button,
  );

  function showErrors(answer) {
    const unplaced = [];
    for (const { pointer, detail } of answer.body?.errors ?? []) {
      const input = form.elements[pointer.slice(2)];
      const place = input?.closest('.field')?.querySelector('.error');
      // Only the first problem of each field, or a short password would show five lines.
      if (!place) {
        unplaced.push(detail);
      } else if (!place.textContent) {
        place.textContent = detail;
        input.setAttribute('aria-invalid', 'true');
      }
    }
    const hasFieldErrors = form.querySelector('[aria-invalid]');
    message.textContent = hasFieldErrors
      ? unplaced.join(' ')
      : describeError(answer);
    hasFieldErrors?.focus();
  }

  async function submit() {
    message.textContent = '';
    for (const input of form.querySelectorAll('[aria-invalid]')) {
      input.removeAttribute('aria-invalid');
      input.closest('.field').querySelector('.error').textContent = '';
    }

    const input = Object.fromEntries(
      fields.map(({ name, type }) => {
        const element = form.elements[name];
        return [name, type === 'checkbox' ? element.checked : element.value];
      }),
    );

    button.disabled = true;
    const answer = await send(input);
    button.disabled = false;

    if (answer.ok) {
      onSuccess?.(input);
    } else if (isOutage(answer)) {
      // What the user has typed stays in the form.
      openRetryDialog(answer, submit);
    } else {
      showErrors(answer);
    }
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    submit();
  });
  return form;
}
