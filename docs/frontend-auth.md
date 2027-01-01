# Login and session in the frontend

What the Angular app must do so that login, logout and sessions work correctly. The rules of the gateway behind it are in [ADR 0028](decisions/0028-login-and-logout.md) (login and logout) and [ADR 0029](decisions/0029-session-check.md) (session check), and every error code is explained in [errors.md](errors.md).

**A working example** is the demo app at `https://localhost/dev/app/` (`tools/test-page/app/`, plain JavaScript). It does everything below that happens in the browser. It has no server-side rendering, so the parts about the Angular server are only described here.

| In the demo app | In Angular |
|---|---|
| `api.js` | an `HttpClient` interceptor |
| `auth.js` | a service with a signal for the user |
| `router.js` | route guards |

## The two cookies

| | `__Host-sid` | `__Host-csrf` |
|---|---|---|
| What it is | the session id | a random value that proves a write comes from our own page |
| Browser JavaScript can read it | no | yes |
| The Angular server can read it | yes, in the request's `Cookie` header | yes |

The gateway sets and clears both. The frontend does only one thing to them itself: it deletes `__Host-csrf` at a logout.

## Three states, not two

The app needs three states for the login, because during an outage nobody can say whether the user is logged in:

| State | Meaning | Header shows | Login-only page |
|---|---|---|---|
| `guest` | nobody is logged in | "Log in" and "Sign up" | go to the login page |
| `user` | the gateway has confirmed the user | initials | show it |
| `unknown` | there is a login, but the gateway can't check it right now | saved initials, or a person icon | stay, and show "We can't load this right now" |

With only two states, `unknown` would become `guest`, and every short Redis outage would look like a logout.

**The place for the login in the header always has the same size,** in all three states. Otherwise the header jumps when the state changes, and the page gets a worse Lighthouse score (layout shift).

## Opening a page

The Angular server renders the first page. It looks at the visitor's cookies, and asks `GET /api/v1/auth/user-info` if at least one of the two is there:

| Cookies | Answer of `user-info` | State |
|---|---|---|
| none | not asked | `guest` |
| only `__Host-sid` | `401`, clears the cookies | `guest` |
| only `__Host-csrf` | `401`, clears the cookies | `guest` |
| both | `200` with a user | `user` |
| both | `401`, clears the cookies | `guest` |
| both | `503`, or no answer in time | `unknown` |

- **Only `__Host-sid`** is what a logout without a network leaves behind. Show `guest`, whatever the answer is. The request is still needed, because it makes the gateway end the old session.
- **The cookies decide, not the `503`.** A `503` alone doesn't mean that someone is logged in. Without `__Host-csrf`, the state is `guest` even during an outage.

### What the Angular server must do
- **Pass the visitor's cookies on** to the gateway: the `Cookie` header of the page request.
- **Pass the visitor's IP address on,** in `X-Forwarded-For`. Otherwise the gateway sees only the address of the Angular server, and all visitors who are not logged in share one rate limit.
  - Take the address from the `X-Forwarded-For` that our proxy has set, and send only this one address.
  - Call the gateway directly, at its internal address. On the way through the public address, the proxy would replace the header with the address of the Angular server.
- **Pass every `Set-Cookie` of the gateway back** to the browser. There can be two in one answer, and they must stay two separate headers.
- **Wait about 1 second at most,** and don't try again. A visitor should get the page during an outage too. The browser tries again later.
- **Hand the result to the browser** with `TransferState`: the state and the user. Then the browser doesn't ask a second time.
- **Send `Cache-Control: private, no-store`** with every page that was rendered for a visitor with cookies.

In Angular, `REQUEST` and `RESPONSE_INIT` (from `@angular/core`) give access to the page request and to the headers of the answer. They are `null` in the browser, and for pages that were built in advance (prerendering). Such a page knows no visitor, so there the browser has to ask `user-info` itself.

### Which status the page gets

| Page | `guest` | `user` | `unknown` |
|---|---|---|---|
| public, for example a post | 200 | 200 | 200 |
| login-only, for example the account | redirect to the login | 200 | 503, with "We can't load this right now" |

### In the browser, if the state is `unknown`
1. **Show the saved initials,** if there are any. The app keeps the user object of the last login in `localStorage`. Do this after hydration: the server can't read `localStorage`, so it always renders the person icon. Both have the same size, so nothing jumps.
2. **Ask `user-info` again** after 5, 15 and 30 seconds, then every 30 seconds.
3. **Show no popup.** The user has done nothing wrong, and reading still works. A popup with "Try again" comes only when something the user does fails.

**The saved user is only for display, never a permission.** Anyone can edit `localStorage`. Delete it when the state becomes `guest`.

## Requests

**Every request** sends the language of the site in `Accept-Language` (`en` or `bg`).

**Every write** (`POST`, `PUT`, `PATCH`, `DELETE`) also sends the value of `__Host-csrf` in the header `X-CSRF-Token`:
- **Read the cookie again before every write.** A login in another tab changes it, and a remembered value would get a `403`.
- **If the cookie is missing, leave the header out.**
- Angular can do both by itself: `withXsrfConfiguration({ cookieName: '__Host-csrf', headerName: 'X-CSRF-Token' })`. Call the API with `/api/v1/...`, without a host: older Angular versions add the header only to such addresses.

**After a `401` with the code `AUTH_SESSION_INVALIDATED`,** the session is over and the gateway has cleared the cookies:

| Request | What to do |
|---|---|
| read, in the browser | set the state to `guest`, then send the same request once more. It has no cookies now, so public content arrives |
| read, on the Angular server | the same, but without the `Cookie` header. The server still has the old cookies from the page request |
| write | don't repeat it. Show "Your session has ended", and keep the text the user has typed |

Repeat only once, or a mistake could turn into an endless loop.

**Check the `code`, not only the status.** A wrong password is a `401` too, and it has nothing to do with the session.

## Login
1. Send `POST /auth/login` with `email`, `password` and `rememberMe`. `rememberMe` is required, so always send what the checkbox says.
2. The answer contains the user. Show it at once, no `user-info` is needed.
3. Save the user for display, and tell the other tabs.
4. Go back to the page that needed the login. Accept only pages of our own app as the target. Otherwise a link could send the user to a foreign website after the login.

## Logout
The order matters:
1. **Delete `__Host-csrf`.** This works without a network too, and without this cookie the login is over.
2. Set the state to `guest`, delete the saved user, and tell the other tabs.
3. Send `POST /auth/logout`, with `keepalive: true`, so that the browser finishes the request even if the tab is closed.
4. **Ignore the answer.** If the request fails, the next one finishes the logout.

To delete the cookie, repeat its attributes. Without `Secure` and `Path=/`, the browser keeps it and reports no error:

```js
document.cookie = '__Host-csrf=; Max-Age=0; Path=/; Secure; SameSite=Lax';
```

## When the session ends by itself
It ends after 24 hours without a request, or after 30 days with "remember me". It can also be ended from another device.

- Show a dialog, "Your session has ended", with "Log in" and "Continue as guest".
- **Keep what the user has typed,** and bring them back to the same page after the login.
- **Show it only once,** even if several requests get the `401` at the same time.
- **Show it only if the page has shown the user as logged in.** After an offline logout, the `401` is expected and nobody needs to hear about it.

## Heartbeat
Someone who writes a long comment sends no requests, and the session could end meanwhile. So the app sends `POST /auth/heartbeat` while the user is active, **at most once an hour for all tabs together.**

- **Active means:** `mousemove`, `mousedown`, `keydown`, `touchstart` or `scroll`, or coming back to the tab (`visibilitychange`). Listen on `document` with `{ capture: true, passive: true }`. A scroll inside a box is not noticed without `capture`.
- **Don't use a timer alone.** It would keep the session alive for someone who has left the computer.
- **Listen outside Angular's zone** (`runOutsideAngular`), if the app uses zone.js. Otherwise every mouse move starts a change detection.
- **Remember the time before you send,** or the next mouse move sends a second heartbeat.
- **A login and `user-info` count too,** because they also extend the session.

| Answer | What to do |
|---|---|
| `204` | tell the other tabs the time, so that they wait too |
| `401 AUTH_SESSION_INVALIDATED` | the session has ended, see above |
| `401 AUTH_REQUIRED` | the same. Both cookies are gone, for example deleted by hand |
| `403 CSRF_TOKEN_INVALID` | ask `user-info` who is logged in now |
| `503`, or no answer | try again at the next activity, but not before 30 seconds |

## Several tabs
The tabs talk to each other with a `BroadcastChannel`. A tab that receives a message sends no request.

| Message | When | The other tabs |
|---|---|---|
| user, with the user object | login, or `user-info` has confirmed the user | show the user, close the "session has ended" dialog |
| guest | logout | show "Log in", and leave login-only pages |
| ended | the session has ended | show the dialog |
| heartbeat, with the time | a heartbeat was sent | start their hour again |

- **Never send a password or the CSRF value** in a message.
- **When a tab becomes visible again,** compare `__Host-csrf` with the value from the last confirmed login. If it is different, ask `user-info`.
- **After the back button,** the browser can show an old copy of the page, with a user who has logged out since. Ask `user-info` in the `pageshow` event if `event.persisted` is true.
- **Ignore old answers.** If the state has changed while a `user-info` was running, for example through a logout, its answer is too old.

**Why not only watch the cookie?** JavaScript can't see `__Host-sid` at all. And when a session ends in Redis, no cookie changes until the next request. Only the gateway knows who is logged in.

## Pages and roles

| Page | Who | Otherwise |
|---|---|---|
| account, later the admin pages | `user` | `guest`: to the login, then back. `unknown`: stay |
| log in, sign up, confirm the code, later reset the password | `guest` | `user`: to the page they came for, or home |

- **Guards are only for comfort.** They keep people from seeing a page that can't work. The protection is in the gateway and the services.
- **Hide buttons that a role may not use.** `role` is in the user object (`admin` or `user`).

## CDN
**A CDN must never store a page or an answer that belongs to one user.** The next visitor would see that user's name, or would even get their cookies.

- Pages rendered for a visitor with cookies: `Cache-Control: private, no-store`, as above.
- `user-info` already sends `no-store`.
- The CDN must pass `Cookie`, `Set-Cookie` and `Origin` on for `/api/*`, and store nothing there unless the gateway allows it.

## Error codes
Show your own text for each `code`. `title` is the fallback for codes that the app doesn't know yet.

| Code | What the app does |
|---|---|
| `VALIDATION_FAILED` | show each `detail` under its field (`pointer`) |
| `AUTH_CREDENTIALS_INVALID` | "Wrong email or password, or email not confirmed". Keep the email, empty the password |
| `AUTH_CODE_INVALID` | "Wrong or expired code", with links to a new code and to the login |
| `AUTH_SESSION_INVALIDATED` | see "Requests" above |
| `AUTH_REQUIRED` | to the login page, then back |
| `AUTH_ROLE_REQUIRED` | "You are not allowed to do this". Not to the login page, because a new login changes nothing |
| `CSRF_TOKEN_INVALID` | keep the user logged in, ask `user-info`, and let the user try again |
| `RATE_LIMITED` | "Try again in N minutes", from `Retry-After` (in seconds). Don't retry before that |
| `AUTH_UNAVAILABLE`, `RATE_LIMIT_UNAVAILABLE` | "This is unavailable right now", with "Try again". Never log the user out |
| no answer at all | the same |
| `INTERNAL_ERROR`, and every code you don't know | a general text, and the `instance` value for a report |

**Don't repeat a failed login, registration or code by itself.** Only a few tries are allowed (3 or 5), and every one counts. Let the user press the button.

## Known weakness
**A slow, old `401` can end a new login.** Say a request is still running with an old session, and the user logs in again meanwhile. If the `401` arrives after the new login, it clears the new cookies, because the browser can't see that they are newer. The user has to log in once more. This is rare, and the frontend can't prevent it: the browser deletes the cookies before JavaScript sees the answer.
