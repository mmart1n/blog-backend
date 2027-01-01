# Error codes

Every error from the API is an RFC 9457 `application/problem+json` body with a stable `code` (ADR 0012):

```json
{
  "type": "https://github.com/mmart1n/blog-backend/blob/main/docs/errors.md#route_not_found",
  "title": "Route not found",
  "status": 404,
  "code": "ROUTE_NOT_FOUND",
  "instance": "urn:uuid:0199a8f2-7c41-7e3a-9b1d-4f6e2a8c5d10"
}
```

- **`code`** is what clients branch on. It never changes once released; new codes are only added. `title` and `detail` are for people and get translated, so never compare them in code.
- **`type`** links to the code's section on this page.
- **`instance`** is the request's correlation id, also sent as the `X-Request-Id` header. Quote it when reporting a problem: it finds every log line of that request.

The codes are defined in `libs/contracts/src/lib/errors/error-code.ts`. Adding one means adding its section here, with a heading that is exactly the code: GitHub turns `## SOME_CODE` into the anchor `#some_code`, which is where `type` points.

## Language

`title` comes in the language the request asks for with `Accept-Language`: `en` or `bg`, anything else gets `en`. The response says which one it got in `Content-Language`, and sends `Vary: Accept-Language` so caches keep one copy per language. `code`, `type` and `instance` are the same in every language.

For the FE:
- **Send the UI's language as `Accept-Language` on every API request** (one HTTP interceptor). The browser's own header follows the browser or OS settings, not the language picked on the site, so without this a Bulgarian browser showing the English UI gets Bulgarian errors.
- **Show your own text per `code`,** translated with the rest of the UI. The `title` is a fallback for codes the FE does not know yet and for other API clients.

## 500 or 503

Both mean that the request was fine and the problem is on the server. The difference is whether trying again helps:

| Status | What it means | Does trying again help? |
|---|---|---|
| `500` | A bug on our side | Usually not |
| `503` | Something the server needs is not working right now | Yes, a little later |

A `503` says in its `code` what is missing:

| Code | When |
|---|---|
| [`AUTH_UNAVAILABLE`](#auth_unavailable) | The service that keeps the accounts (Cognito) or the store that keeps the sessions (Redis) is down |
| [`RATE_LIMIT_UNAVAILABLE`](#rate_limit_unavailable) | Redis is down, so the limit of a sensitive endpoint can't be checked |

If Redis is down, the sensitive endpoints, such as login and register, always answer `RATE_LIMIT_UNAVAILABLE`. They check the limit first, so the request stops there and never gets to the sessions. For the FE it makes no difference: the text for the user is the same.

The probe `/health/ready` also answers `503` while the server is shutting down, so that it gets no new requests. Only Docker or Kubernetes see that one. It is not part of the API and has no `code`.

## ROUTE_NOT_FOUND

**Status:** 404

No route matches the method and path of the request. Check the URL, the `/api/v1` prefix and the HTTP method. This is not the code for a missing resource on an existing route (for example a post that does not exist): those get their own codes.

## INTERNAL_ERROR

**Status:** 500

Something failed on the server that the client could not have caused or fixed. The response has no `detail`, on purpose: the real error can contain internal details (queries, file paths, hostnames), so it is only logged on the server, on the request's log line. Retrying later may work. If it keeps happening, report the `instance` value.

## VALIDATION_FAILED

**Status:** 400

A body, query or path value broke the endpoint's rules: a field is missing, has the wrong type, is out of range, or is not accepted at all. The response lists every problem at once in `errors`, one entry per field:

```json
"errors": [
  { "in": "body", "pointer": "#/title", "code": "too_small", "detail": "Too small: expected string to have >=3 characters" },
  { "in": "body", "pointer": "#/role", "code": "unrecognized_keys", "detail": "Unrecognized key: \"role\"" }
]
```

- **`in`**: which part of the request, `body`, `query` or `params`.
- **`pointer`**: a JSON Pointer (RFC 6901) to the field, as a URI fragment. `#/tags/0` is the first item of `tags`, and `#` alone is the whole part (for example a missing body). A `/` inside a field name is written `~1`, and a `~` is written `~0`.
- **`code`**: the kind of problem, from the validation library (zod): `invalid_type`, `too_small`, `too_big`, `invalid_format`, `unrecognized_keys` and others. New kinds may appear, so handle unknown ones with a generic message.
- **`detail`**: a message for people, in the request's language. For the rules that a user breaks by typing, it is a sentence you can show as it is, for example `Add an uppercase letter (A-Z)` for a password. A value that is too long gets a more technical one (`Too big: ...`), so set `maxlength` on the input.

One field can have several entries, one per broken rule: a password can lack both a digit and a symbol. For the FE: show every `detail` under the field that `pointer` names. The `code` is not enough to tell them apart, because both are `invalid_format`.

Unknown fields are always refused (`unrecognized_keys`), so a request cannot set fields the endpoint does not expect, such as `role`. Fix the listed fields and send the request again.

A pagination cursor that was changed or made up is reported here too, as one entry `{ "in": "query", "pointer": "#/cursor", "code": "custom" }`. Drop the cursor and load the list from the start.

## MALFORMED_JSON

**Status:** 400

The body was sent as `application/json` but is not valid JSON: a missing quote, a trailing comma, an unquoted value. Nothing in it was read. The response does not repeat the body or the parser's message.

## PAYLOAD_TOO_LARGE

**Status:** 413

The body is larger than the API accepts (100 KB for JSON). The server stops reading at the limit, so nothing in it was processed. Send a smaller body.

## UNSUPPORTED_CONTENT_ENCODING

**Status:** 415

The `Content-Encoding` header names a compression the server cannot undo, such as `Content-Encoding: bogus`. Only `gzip`, `deflate`, `br` and `identity` are accepted. Nothing in the body was read. Send it uncompressed (leave the header out) or with one of those.

## UNSUPPORTED_CHARSET

**Status:** 415

The `charset` in `Content-Type` is one the server cannot decode, such as `application/json; charset=bogus`. Nothing in the body was read. Send the body as UTF-8, or leave `charset` out, which means UTF-8 for JSON.

## BAD_REQUEST

**Status:** 400 (or another 4xx, if the server's body parser chose one)

The body could not be read for a reason that has no code of its own: the connection dropped before the body was complete, the body was shorter or longer than its `Content-Length`, or a body marked `Content-Encoding: gzip` did not unpack. Nothing in it was processed. The response has no `detail`, because the parser's message is in English and describes internals. Check how the request is built and send it again.

## MALFORMED_URL

**Status:** 400

A value in the URL path has a broken `%` escape and cannot be decoded, such as `/api/v1/posts/%E0%A4%A` (the last escape is missing a digit). Nothing was processed. The response has no `detail`, because the server's message repeats the raw value. Encode every value put into a path with `encodeURIComponent` and send the request again.

## ORIGIN_NOT_ALLOWED

**Status:** 403

A write (`POST`, `PUT`, `PATCH`, `DELETE`) did not come from an allowed site. Every write must carry an `Origin` header naming the site's own address or one of the configured CORS origins; a missing header is refused too. This is the defence against cross-site request forgery (CSRF): another site cannot make a visitor's browser change anything here. Reads (`GET`) are not affected. Nothing was changed.

Browsers add the header by themselves, so the site's own pages never get this error. Tools such as Postman and curl do not: add `Origin: https://localhost` (locally) to their writes.

## RATE_LIMITED

**Status:** 429

Too many requests in a short time. Each group of endpoints has its own limit (ADR 0006): for example 300 requests a minute for most of the API, far fewer for login. The limit is counted per user, or per IP address for visitors who are not logged in. The request was not processed.

Login, registration, confirming an account, resending the code and resetting a password are counted twice: per IP address, and per email in the request. So a user can get this error on their first try, if someone else has just used the same email or the same network. It does not say whether an account with that email exists.

The response says when to try again:
- **`Retry-After`**: the number of seconds to wait. After that, the same request works again.
- **`RateLimit`** and **`RateLimit-Policy`**: how much of the limit is left, and which limit this is (the IETF draft format). If several limits apply, each has its own entry, separated by commas: `"default"; r=297; t=42, "login-ip"; r=4; t=900, "login-email"; r=0; t=600`.

For the FE: show "Too many attempts, try again in N minutes" with N from `Retry-After` (it is in seconds, and can be up to an hour), and do not retry before then. Retrying sooner only counts against the limit again.

## RATE_LIMIT_UNAVAILABLE

**Status:** 503

The server cannot check the rate limit right now, and this endpoint refuses rather than run without one. Only endpoints that would be dangerous without a limit do this: login, registration, confirming an account, resending the code, password reset and new translations. Everything else keeps working during the outage. Nothing was processed, so sending the same request again is safe.

For the FE: show "This is unavailable right now, try again in a moment". The cause is on the server side, so there is nothing for the user to fix.

## AUTH_CODE_INVALID

**Status:** 400

The confirmation code from the email was not accepted. The answer is the same for every reason, on purpose:
- the code is wrong
- the code is too old, or a newer one was sent (only the newest works)
- there were too many wrong codes for this account
- the account is already confirmed
- no account has this email

With a different answer for the last two, anyone could find out who is registered (ADR 0026).

A code that is not six digits gets `VALIDATION_FAILED` instead.

For the FE: show "Wrong or expired code", with links to send a new code and to log in. The second one is for users who have already confirmed, for example in another tab.

## AUTH_CREDENTIALS_INVALID

**Status:** 401

The login was refused. The answer is the same for every reason, on purpose:
- the password is wrong
- no account has this email
- the email is not confirmed yet
- an admin has reset the password, so the user must choose a new one first

With a different answer for each, anyone could find out who is registered (ADR 0028).

A login with a missing or invalid field, for example an empty password, gets `VALIDATION_FAILED` instead.

This `401` is only about the login that was just tried. It doesn't end a session and doesn't change any cookies. So the FE must not treat every `401` as "the session is over": check the `code`.

For the FE: show "Wrong email or password, or email not confirmed", with links to send a new code and to reset the password. Keep the email in the form and empty the password field.

## AUTH_SESSION_INVALIDATED

**Status:** 401

The browser sent login cookies, but they are no valid login:
- the session has expired, or was ended on another device
- one of the two cookies is missing, for example after a logout without a network
- the two cookies don't belong together

The request was not processed. If the session still existed, it has ended now. The answer clears both cookies, so the next request is anonymous.

Every endpoint except the health check, registration, login and logout can answer this, also one that needs no login, such as reading a post.

For the FE:
- **A read:** send the same request once more. It has no cookies now, so public content arrives as for any visitor.
- **A write:** show "Your session has expired" with a way to log in. Keep what the user has typed.
- **If the page already shows the user as logged out,** for example after a logout without a network, show no message.

## CSRF_TOKEN_INVALID

**Status:** 403

A write (`POST`, `PUT`, `PATCH`, `DELETE`) from a logged-in user came without the `X-CSRF-Token` header, or its value doesn't belong to the session. This is a defence against cross-site request forgery (CSRF), next to the `Origin` check: another site can make the browser send the cookies, but it can't read the value.

Nothing was changed, and the user stays logged in.

For the FE: read the `__Host-csrf` cookie again before every write, and send its value in the header. Don't keep it in a variable: after a login in another tab, that value is too old. If the cookie is not there, leave the header out.

## AUTH_REQUIRED

**Status:** 401

This endpoint needs a login, and the request came without one. Nothing was processed.

The difference to `AUTH_SESSION_INVALIDATED`: there, the browser sent cookies of a login that has ended. Here, it sent none.

`GET /api/v1/auth/user-info` never answers this. For a visitor who is not logged in, it answers `200` with `"user": null`.

For the FE: show the login page, and bring the user back to where they were afterwards.

## AUTH_ROLE_REQUIRED

**Status:** 403

The user is logged in, but their role may not do this. For example, only the admin can create posts. Nothing was changed, and the user stays logged in.

For the FE: show "You are not allowed to do this". Don't send the user to the login page, because logging in again changes nothing. Normally, nobody sees this error, because the FE hides the buttons that a role may not use (`role` in the answer of login and `user-info`).

## AUTH_UNAVAILABLE

**Status:** 503

Something that accounts and logins need is down or did not answer in time. The rest of the API keeps working. It is one of these two:
- the service that keeps the accounts (Cognito)
- the store that keeps the sessions (Redis)

It does not mean that the user is logged out. If the store is down, the server can't check the session, but it may still be there afterwards (ADR 0027). So the FE keeps showing the user as logged in.

An example: Ann edits a comment while the session store is down. The server can't check who she is, so it refuses with this error, and nothing is saved. The FE keeps her logged in and keeps her text in the field. A minute later she presses "Save" again, and it works. If the store has lost its data in the meantime, she gets a `401` instead, and only then does the FE ask her to log in again.

Unlike with `RATE_LIMIT_UNAVAILABLE`, the request may have been processed: perhaps only the answer got lost. Sending it again does no harm. But if the first request did go through, the second answer can be surprising:
- **register**: 202, as usual. No second account is created, and no second email is sent. If no code has arrived, ask for a new one.
- **confirm**: `AUTH_CODE_INVALID`, because the account is already confirmed. The user can log in.
- **resend code**: 202, but there may now be two emails. Only the code in the newest one works.
- **login**: 200, as usual, with a new session.
- **logout**: 204, as usual, also if the session has already ended.

Logout is the one case where the FE doesn't show this error. It has already deleted the `__Host-csrf` cookie and shows the user as logged out, whatever the answer is (ADR 0028).

For the FE: show "This is unavailable right now, try again in a moment", and let the user decide when. Do not retry automatically: every try counts against the rate limit, and there are only 3 or 5.
