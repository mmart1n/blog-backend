// Light, dark, or "system": like the computer's setting, also when that changes in the evening.
//
// A normal script in the <head>, not a module: it must run before the browser draws the page.
// Otherwise someone with the dark theme would see a white flash at every load.
(() => {
  const KEY = 'demo-theme';
  const systemDark = matchMedia('(prefers-color-scheme: dark)');

  function getChoice() {
    const saved = localStorage.getItem(KEY);
    return saved === 'light' || saved === 'dark' ? saved : 'system';
  }

  function apply() {
    const choice = getChoice();
    const system = systemDark.matches ? 'dark' : 'light';
    // The attribute is for the CSS: it sets `color-scheme`, which all `light-dark()` colors follow.
    document.documentElement.dataset.theme =
      choice === 'system' ? system : choice;

    // At the first call, the page has no menu yet.
    document
      .querySelector('#theme summary use')
      ?.setAttribute('href', `#icon-${choice}`);
    for (const button of document.querySelectorAll('#theme button')) {
      button.setAttribute('aria-pressed', String(button.value === choice));
    }
  }

  apply();
  // i18n.js translates the page a moment later. Until then, the CSS hides the English texts.
  document.documentElement.lang =
    localStorage.getItem('demo-language') === 'bg' ? 'bg' : 'en';

  systemDark.addEventListener('change', apply);
  // The choice was made in another tab.
  addEventListener('storage', apply);

  document.addEventListener('DOMContentLoaded', () => {
    apply();
    const menu = document.getElementById('theme');

    for (const button of menu.querySelectorAll('button')) {
      button.addEventListener('click', () => {
        localStorage.setItem(KEY, button.value);
        apply();
        menu.open = false;
        menu.querySelector('summary').focus();
      });
    }

    // `<details>` opens and closes by itself, but doesn't know these two.
    document.addEventListener('click', ({ target }) => {
      if (!menu.contains(target)) {
        menu.open = false;
      }
    });
    menu.addEventListener('keydown', ({ key }) => {
      if (key === 'Escape') {
        menu.open = false;
        menu.querySelector('summary').focus();
      }
    });
  });
})();
