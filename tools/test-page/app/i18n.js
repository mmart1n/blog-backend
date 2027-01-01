// The language of the site. The same choice goes to the gateway in `Accept-Language`, for its errors.
//
// The English text is the key, so a missing translation shows English and never an empty place.

const KEY = 'demo-language';

const BG = {
  // Header and demo tools
  Main: 'Основно меню',
  Home: 'Начало',
  Blog: 'Блог',
  'Log in': 'Вход',
  'Sign up': 'Регистрация',
  'Log out': 'Изход',
  Account: 'Профил',
  'Account of {name}': 'Профил на {name}',
  Language: 'Език',
  Theme: 'Тема',
  Light: 'Светла',
  Dark: 'Тъмна',
  System: 'Системна',
  'Demo tools': 'Инструменти',
  'Heartbeat at most every': 'Сигнал за активност най-много на всеки',
  '1 hour': '1 час',
  '10 seconds': '10 секунди',
  'Session extended:': 'Сесията е удължена:',
  'not yet': 'още не',
  'Send now': 'Изпрати сега',

  Menu: 'Меню',

  // Footer
  'Stories about the parts of a website that nobody sees.':
    'Истории за частите на един сайт, които никой не вижда.',
  Explore: 'Разгледайте',
  Topics: 'Теми',
  'Test page': 'Тестова страница',
  'Source code': 'Изходен код',
  'Only two cookies, and both are for your login.':
    'Само две бисквитки и двете са за входа ви.',
  'Back to the top': 'Нагоре',

  // Home and blog
  'Notes from the': 'Бележки от',
  'quiet side of the web': 'тихата страна на интернет',
  'What would you like to read about?': 'За какво ви се чете?',
  Search: 'Търсене',
  'Nothing found for “{search}”.': 'Няма нищо за „{search}“.',
  'Show all posts': 'Всички публикации',
  'Small stories about the parts nobody sees':
    'Малки истории за частите, които никой не вижда',
  'Four topics, short posts, and always the reason behind the code.':
    'Четири теми, кратки публикации и винаги причината зад кода.',
  'Cookies, logins and the attacks they have to survive.':
    'Бисквитки, входове и атаките, на които трябва да устоят.',
  'Sessions, queues and caches, explained by using them.':
    'Сесии, опашки и кешове, обяснени в действие.',
  'Tabs, guards and pages that never jump.':
    'Раздели, защитени страници и екрани, които не подскачат.',
  'What happens when a part of the system is down.':
    'Какво става, когато част от системата не работи.',
  'What happens when you press “Log in”?':
    'Какво става, когато натиснете „Вход“?',
  'Three stops, less than a second.': 'Три спирки за по-малко от секунда.',
  'You press “Log in”': 'Натискате „Вход“',
  'The browser sends your email and password.':
    'Браузърът изпраща имейла и паролата ви.',
  'The gateway checks them': 'Сървърът ги проверява',
  'Only it may talk to the service with the accounts.':
    'Само той има достъп до услугата с профилите.',
  'Redis remembers you': 'Redis ви запомня',
  'And your browser gets a cookie for next time.':
    'А браузърът ви получава бисквитка за следващия път.',
  'Fresh ink': 'Прясно мастило',
  'Placeholders for now. The real posts arrive with milestone 7.':
    'Засега са само примерни. Истинските публикации идват в етап 7.',
  '{minutes} min': '{minutes} мин',
  Security: 'Сигурност',
  Backend: 'Бекенд',
  Frontend: 'Фронтенд',
  Operations: 'Поддръжка',
  'Cookies that nobody can steal': 'Бисквитки, които никой не може да открадне',
  'A session is just a key in Redis': 'Сесията е просто ключ в Redis',
  'What a heartbeat is good for': 'За какво служи сигналът за активност',
  'When the cache is down': 'Когато кешът не работи',
  'Two tabs, one login': 'Два раздела, един вход',
  'Why every logout has an order': 'Защо всеки изход си има ред',

  // Forms
  Email: 'Имейл',
  Password: 'Парола',
  'Remember me': 'Запомни ме',
  'First name': 'Име',
  'Last name': 'Фамилия',
  'Welcome back': 'Добре дошли отново',
  'Log in to write comments and keep your place.':
    'Влезте, за да пишете коментари.',
  'New here?': 'За първи път тук?',
  'Create an account': 'Създайте профил',
  'Waiting for a code?': 'Чакате код?',
  'Confirm your email': 'Потвърдете имейла си',
  'Create your account': 'Създайте своя профил',
  'It takes a minute. We send you a code to confirm your email.':
    'Отнема минута. Ще ви изпратим код, с който да потвърдите имейла си.',
  'Already have an account?': 'Вече имате профил?',
  Confirm: 'Потвърждаване',
  '6-digit code': '6-цифрен код',
  'Check your email': 'Проверете пощата си',
  'If this address can be registered, a 6-digit code is waiting in its inbox.':
    'Ако този адрес може да бъде регистриран, там ви чака 6-цифрен код.',
  'Nothing there?': 'Няма нищо?',
  'Send again': 'Изпратете отново',
  'Local demo: read it in': 'Локално демо: прочетете го в',
  'Your email is confirmed. You can log in now.':
    'Имейлът ви е потвърден. Вече можете да влезете.',
  'If this address waits for a code, a new one is on its way.':
    'Ако този адрес чака код, нов е на път.',

  // Account
  "We can't load this right now. We keep trying.":
    'В момента не можем да заредим това. Продължаваме да опитваме.',
  "We can't reach the server right now. We keep trying.":
    'В момента няма връзка със сървъра. Продължаваме да опитваме.',
  Role: 'Роля',
  Admin: 'Администратор',
  Reader: 'Читател',
  'Changing it comes with the next auth step': 'Смяната ѝ предстои',

  // Messages
  'That did not work': 'Не се получи',
  'Try again': 'Опитайте отново',
  Close: 'Затваряне',
  "We can't reach the server right now. Please try again.":
    'В момента няма връзка със сървъра. Моля, опитайте отново.',
  'Something went wrong.': 'Нещо се обърка.',
  '(try again in {seconds} s)': '(опитайте отново след {seconds} сек)',
  'Your session has ended': 'Сесията ви е приключила',
  'Log in again to go on where you were.':
    'Влезте отново, за да продължите оттам, където бяхте.',
  'Continue as guest': 'Продължете като гост',
  'Not found': 'Няма такава страница',
  'This page is blank': 'Тази страница е празна',
  'Nothing is written at {path}.': 'На адрес {path} няма нищо.',
  'Go home': 'Към началото',
};

const listeners = [];

export const getLanguage = () =>
  localStorage.getItem(KEY) === 'bg' ? 'bg' : 'en';

/** `t('Nothing is written at {path}.', { path })` */
export function t(text, values = {}) {
  const translated = getLanguage() === 'bg' ? (BG[text] ?? text) : text;
  return translated.replace(/\{(\w+)\}/g, (_, name) => values[name]);
}

/** A search must also find a text that was typed or linked in the other language. */
export const inAllLanguages = (text) => `${text} ${BG[text] ?? ''}`;

/** Translates the texts that are already in index.html. */
function translateDocument() {
  document.documentElement.lang = getLanguage();
  for (const element of document.querySelectorAll('[data-t]')) {
    // The first time, the element still has its English text, which is the key.
    element.dataset.t ||= element.textContent.trim();
    element.textContent = t(element.dataset.t);
  }
  for (const element of document.querySelectorAll('[data-t-label]')) {
    element.setAttribute('aria-label', t(element.dataset.tLabel));
  }
  document.documentElement.dataset.translated = '';
}

function update() {
  translateDocument();
  for (const listener of listeners) {
    listener();
  }
}

export function onLanguageChange(listener) {
  listeners.push(listener);
}

export function setLanguage(language) {
  localStorage.setItem(KEY, language);
  update();
}

// Changed in another tab.
addEventListener('storage', ({ key }) => {
  if (key === KEY) {
    update();
  }
});

translateDocument();
