# 0029: Session check on every request

Status: accepted

## Context
After a login, the browser sends two cookies with every request (ADR 0028), and the session is in Redis (ADR 0027). Until now, only the logout looked at them. Still open were:
- Where the check runs. The default rate limit should count per user, so it needs to know the user. But a check before the limit costs work for requests that are not counted yet.
- What a request with broken cookies gets, above all for a post that everyone may read.
- What happens while Redis is down.
- Which answers send the cookies again, so that a "remember me" login doesn't end after 30 days of regular use.

## Decision
**The check has two parts,** with the default rate limit between them (`app.ts`):

| Order | Step | What it does |
|---|---|---|
| 1 | `Origin` check | refuses writes from other websites, without Redis |
| 2 | `loadSession` | finds out who sends the request, and never refuses anything |
| 3 | default rate limit | counts per user if someone is logged in, otherwise per IP address |
| 4 | JSON parser, health, register, login, logout | these routes ignore broken cookies |
| 5 | `enforceSession` | acts on what `loadSession` has found |
| 6 | all other routes | |

**The place of a route decides whether it is protected.** There is no list of exceptions. Every new route goes below `enforceSession`, so nobody has to remember the check. Login must be above it: otherwise Ann, whose session has expired, would get a 401 for her old cookies each time she tries to log in again.

**`loadSession` has four results:**

| Result | When | What `enforceSession` does |
|---|---|---|
| `anonymous` | no cookies | lets the request go on |
| `active` | both cookies belong to a session that exists | checks the CSRF header on writes, then extends the session |
| `broken` | one cookie is missing, the two don't belong together, or the session is gone | ends the session if it still exists, clears both cookies, `401 AUTH_SESSION_INVALIDATED` |
| `unknown` | Redis is down | reads go on, writes get `503 AUTH_UNAVAILABLE`, the cookies stay |

- **`broken` also finishes an offline logout.** Without a network, the frontend can only delete `__Host-csrf` (ADR 0028). The next request then arrives with `__Host-sid` alone, and the gateway does the rest, in the same way as a normal logout.
- **The 401 also comes for a read that needs no login.** Otherwise the page would go on showing Ann as logged in, until her next comment is refused. The cookies are gone after this answer, so the same read works when it is sent again.
- **`unknown` is not "logged out".** The session may still be there when Redis is back. Everyone may read the posts, so that keeps working during an outage.

**The CSRF check on writes:** the header `X-CSRF-Token` must have the value that is stored in the session. If it is missing or wrong, the answer is `403 CSRF_TOKEN_INVALID`.
- **The session stays.** The likely reason is a mistake in our own frontend, or a tab that remembered an old value. Nobody should be logged out for that.
- **A refused write doesn't extend the session.** The check comes first.

**Extending the session and sending the cookies again are separate:**
- **Every accepted request extends the session in Redis** (`EXPIRE`).
- **Only `user-info` and `heartbeat` send the cookies again,** with the same values. Say a slow request is still running while Ann logs out. If every answer carried the cookies, this one would arrive last and put the old ones back into her browser.

**The two new endpoints,** both under `/api/v1/auth`:

| Endpoint | Answer |
|---|---|
| `GET /user-info` | 200 with the user as in the login answer, or `{ user: null }` if nobody is logged in. Never cached (`Cache-Control: no-store`) |
| `POST /heartbeat` | 204, no body. Needs a login and the CSRF header |

`heartbeat` is for someone who reads or types for a long time. The browser sends no requests then, and the session could end.

**Does a route need a login?** Each route uses one of these, never both:

| On the route | Who may use it | Otherwise |
|---|---|---|
| nothing | everyone | |
| `requireSession` | every logged-in user | `401 AUTH_REQUIRED` |
| `requireRole('admin')` | only the admin | `401 AUTH_REQUIRED`, or `403 AUTH_ROLE_REQUIRED` for a logged-in user |

- **While Redis is down, they answer 503, also for a read.** A 401 would ask people to log in who already are.
- **On a route above `enforceSession`, they answer 500.** That is our mistake, and we must hear about it.
- **The services check the role again** (from M6 on). The gateway is not the only protection.

## Consequences
**What the frontend must do,** in short. The full notes, with tabs, guards and every error code, are in [frontend-auth.md](../frontend-auth.md), and the demo app at `https://localhost/dev/app/` (`tools/test-page/app/`) shows it in a browser:
- **At the start of a page,** call `user-info` if at least one of the two cookies is there. During server-side rendering, the Angular server does this: it passes the visitor's cookies and IP address on to the gateway, and the `Set-Cookie` headers of the answer back to the browser. Without the IP address, all visitors would share one rate limit.
- **After a `401 AUTH_SESSION_INVALIDATED` on a read,** send it once more. The Angular server sends it without the cookies, because it still has the old ones from the visitor's request.
- **After a 503 from `user-info`,** treat the login as unknown, not as logged out. But if `__Host-csrf` is missing, the user has logged out, and the page shows that.
- **Before every write,** read `__Host-csrf` again and send it as `X-CSRF-Token`. A login in another tab changes it. If the cookie is missing, leave the header out.
- **Call `heartbeat` once an hour,** as long as the user is active. Typing counts as activity too.
- **Keep the text the user has typed** when the session has ended, so that they can send it after a new login.
- **Never let a CDN cache a page for a logged-in user.** The next visitor would see that user's name.

**Weaknesses we accept:**
- **Made-up cookies cost one lookup in Redis before the request is counted.** This is the price for counting per user. The lookup is one short `GET`, and a request over the limit still stops right after it.
- **A `user-info` or `heartbeat` that is still running during a logout can bring the old cookies back.** The session is gone, so they open nothing: the next request gets a 401 and clears them.
- **With "remember me", the cookies can end before the session.** That happens to someone who sends requests for 30 days, but never a `user-info` or `heartbeat`. Every page load sends a `user-info`, so this is only possible in theory.
- **While Redis is down, a read with broken cookies works,** and the login ends later, with the first request after the outage.

## Alternatives considered
- **One middleware that does everything, before the rate limit:** simpler to read. But requests with broken cookies would be refused before they are counted, so someone could send as many as they like.
- **One middleware after the rate limit:** nothing uncounted reaches Redis. But the limit could only count per IP address, and everyone in an office would share one limit.
- **A second, higher limit per IP address in front of `loadSession`:** it would also count the made-up cookies. But it costs one more call to Redis for every request, to save one short lookup for the bad ones.
- **A list of routes that skip the check:** a list must be kept up to date, and a wrong entry opens a route without anyone noticing.
- **Treat broken cookies as anonymous on reads:** no repeated request. But the user would not learn that the login has ended.
- **End the session after a wrong CSRF header:** stricter. But a small mistake in the frontend would log people out, and another website can't send the header anyway.
- **Send the cookies with every answer:** the frontend would not need to think about it. But a slow answer could undo a logout in the browser, as described above, and that would happen much more often than with two endpoints.
- **Answer 503 to everything while Redis is down:** simpler, but the whole blog would be down because of the login.
- **Answer 401 from `user-info` for an anonymous visitor:** "nobody" is a normal answer to "who am I?". An error would show up in the browser's console on every visit.
