# 0028: Login and logout

Status: accepted

## Context
A user logs in with an email and a password. Cognito checks them and sends tokens, the session store keeps the tokens (ADR 0027), and the browser gets two cookies (ADR 0006). Still open were:
- What a refused login answers. Cognito's own errors give away who is registered.
- What the browser learns about the user.
- In which order a logout does its steps, and what happens when one of them fails.
- How a logout works without a network.

## Decision
**The endpoints**, both under `/api/v1/auth`:

| Endpoint | Body | Answer |
|---|---|---|
| `POST /login` | `email`, `password`, `rememberMe` | 200 with the user, and both cookies |
| `POST /logout` | none | 204, and both cookies are cleared |

**Login:**
- **The answer contains the user:** `{ user: { id, email, givenName, familyName, role } }`. The frontend can show the name at once, without a second request. The session id and the tokens are never in it.
- **Every refused login is the same `401 AUTH_CREDENTIALS_INVALID`:** a wrong password, an unknown email, an email that is not confirmed yet, or a password that an admin has reset. The title names the reasons a user can fix: "Wrong email or password, or email not confirmed". The real reason is only in our log, without the email.
- **The password rules are not checked here,** only the length (1 to 256 characters). They are for choosing a new password. If we made them stricter one day, users with an older password could no longer log in.
- **If Cognito or Redis is down, the answer is `503 AUTH_UNAVAILABLE`.**
- **A wrong client secret in our config is a 500,** as in ADR 0026. So is a login that Cognito accepts without sending tokens. Both are our mistake, and we must hear about them.
- **Every login makes a new session id and a new CSRF value,** and ignores the cookies that the browser already has. So nobody can give Ann a session id that they know and wait until she logs in with it (session fixation).

**The gateway doesn't check the signature of Cognito's ID token.** The token comes straight from Cognito, over HTTPS, as the answer to our own call. Nobody else could have changed it. A token that arrives in a request is different: anyone can write one. The services will get such tokens from M6 on, and they will check the signature.

**The cookies:**

| | `__Host-sid` | `__Host-csrf` |
|---|---|---|
| Contains | the session id | the CSRF value |
| JavaScript can read it | no (`HttpOnly`) | yes, the frontend sends it back in a header |
| Both have | `Secure`, `Path=/`, `SameSite=Lax`, no `Domain` | the same |
| With "remember me" | kept for 30 days | the same |
| Without it | deleted when the browser closes | the same |

**Our own copy of the CSRF value is in the session in Redis,** encrypted like the rest of it (ADR 0027). From the next PR on, the gateway compares the browser's value with this copy. Comparing only the cookie with the header would show that the two are equal, but not that the value came from us.

`SameSite=Lax` and not `Strict`: with `Strict`, someone who clicks a link to the blog in an email would arrive logged out.

**Logout does three things, in this order:**

| Step | If it fails |
|---|---|
| 1. Delete the session in Redis | `503`, and the cookies stay, so the logout can be tried again |
| 2. Cancel the refresh token at Cognito (`RevokeToken`) | only a warning in the log, the logout goes on |
| 3. Clear both cookies | can't fail on our side |

- **The session comes first,** because deleting it is what logs the user out. With the token first, a failure in between would leave a session that works until its access token expires, and then breaks.
- **Step 1 also takes the session's hash out of the user's list (ADR 0027).** If only that fails, there is a warning in the log, and the logout goes on. The session is already deleted then, and step 2 needs the token that was in it. The hash that stays behind points to nothing, and the next login removes it.
- **A logout without a session is a 204 too:** no cookie, an expired session, or already logged out in another tab. The user wanted to be logged out, and is.
- **Logout doesn't ask for the CSRF value.** The frontend deletes that cookie before it sends the logout (see below). The `Origin` check protects this route instead: another website can't log Ann out.
- **Login has the limits from ADR 0018. Logout has none of its own,** only the default limit of the whole API. A session id can't be guessed.

## Consequences
**For the frontend, the logout works like this:**
1. Delete `__Host-csrf`. JavaScript can do that, also without a network.
2. Send `POST /logout`.
3. Show "logged out", whatever the answer is.

| What happens | In the browser | On the server |
|---|---|---|
| Everything works | both cookies are gone | the session is deleted |
| No network | only `__Host-sid` is left | the session still exists |
| Redis is down (503) | only `__Host-sid` is left | the session still exists |

In the last two cases, the next request must finish the logout. **The session check in the next PR does that:** if one of the two cookies is missing, it logs the session out as above, clears both cookies and answers `401 AUTH_SESSION_INVALIDATED`. Until then, such a session ends only when its idle time is over.

**For the login form:** `rememberMe` is required, so the frontend always sends what the user chose. Next to the error, show links to send a new code and to reset the password.

**Weaknesses we accept:**
- **A user who never confirmed their email doesn't learn that this is the reason.** The title only names it as one of several.
- **Closing the browser is not a safe logout,** even without "remember me". Many browsers bring such cookies back when they reopen the last tabs. The session still ends after 24 hours without use.
- **Logging in again leaves the older session in Redis.** The browser no longer has its id, but someone who copied the cookies earlier does. By using it regularly, they can keep it alive for up to 365 days after that login. "Log out everywhere" ends it, and so does a password change or reset (later in M5).
- **If `RevokeToken` fails, the refresh token stays valid at Cognito,** for up to 365 days after the login. Our only copy was in the deleted session, and using it also needs our client secret.
- **The same happens if Redis deletes the session, but its answer gets lost.** The token was in that answer, so we can't cancel it. The user gets a `503`, although the session is gone.

**To check on real AWS (M16):**
- whether a login with an unknown email takes a different time than one with a wrong password. That would show who is registered, although the answers are the same
- Cognito's own protection for this, the setting `PreventUserExistenceErrors` of the app client

**For trying it out:** the local proxy serves a small test page at `https://localhost/dev/` (`tools/test-page/`). Only a real browser follows all the rules for these cookies. The page is in no service image.

## Alternatives considered
- **Login answers 204, and the frontend asks for the user in a second request:** the login would be simpler. But every login would need two requests, and if the second one fails, the user is logged in without the page knowing who they are.
- **Tell the user "please confirm your email first":** friendlier. But with Floci, Cognito says this even for a wrong password, so anyone could find out who is registered.
- **Check the signature of the ID token in the gateway too:** one more library, and keys to download from Cognito, to protect against a change that can't happen on this way.
- **Clear the cookies even if Redis is down:** it looks like a logout. But the session would still work for anyone who has its id, and the browser could no longer end it.
- **An error if `RevokeToken` fails:** the user would read that the logout failed, although the session is already gone.
- **End the browser's older session at login:** it only works if the browser still sends the old cookie. Usually someone logs in again because the cookie is gone, for example after closing the browser without "remember me". Then we can't know which session was the old one. "Log out everywhere" also covers that case.
