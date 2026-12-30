# 0027: Session store

Status: accepted

## Context
After a login, the browser gets only a random session id in a cookie (ADR 0006). Everything else about the login stays on the server: the user, the role, the CSRF value and the Cognito tokens. Redis is the place for it (ADR 0017). Still open were:
- How long a session lives. 24 hours for everyone would log out weekly readers every time.
- What someone sees who can read Redis.
- How "log out everywhere" finds the sessions of one user.
- What happens when a session is used and deleted at the same moment.

## Decision
**Two kinds of keys:**

| Key | Value | Expires |
|---|---|---|
| `session:<hash of the session id>` | The session as JSON, encrypted | After the idle time |
| `user-sessions:<user id>` | A set with the hashes of all the user's sessions | 365 days after the user's last login |

**How long a session lives:**
- **Idle time: 24 hours, or 30 days with "remember me".** Every request starts it again.
- **Never longer than 365 days after the login,** however often it is used. Cognito's refresh token lives that long too.
- Redis enforces both. The expiry that we set is the smaller of the idle time and the time that is left of the 365 days.

**What Redis gets to see:**
- **The session id is 32 random bytes, and Redis only gets its SHA-256 hash.** Someone who sees the keys can't make a cookie from them. A fast hash is enough, because a random id can't be guessed like a password.
- **The session is encrypted with AES-256-GCM.** The key is in the gateway's config and never in Redis.
- **The hash of the session id is part of the encryption's seal.** A value that is copied to another session's key is refused. Otherwise someone who can write to Redis could copy the admin's session over their own.

**The Redis commands, and why these:**
- **A new session, its hash in the set, and the set's expiry are written in one `MULTI` block.** A crash in between can't leave a set that never expires.
- **Extending uses `EXPIRE`, never `SET`.** `EXPIRE` does nothing if the key is gone. With `SET`, a request that is still running during a logout would bring the session back.
- **Logout uses `GETDEL`.** It returns the session while deleting it. We need the user id in it to clean the set.
- **"Log out everywhere" takes only the hashes it has read out of the set,** and does not delete the whole set. A login at the same moment would otherwise work without being in the set.
- **A new login removes the hashes of expired sessions from the set.** Redis deletes an expired session, but doesn't know that its hash is in a set.

**Finding and extending are two functions.** The gateway must compare the CSRF value in between, and that value is inside the session. One function for both would let a request with a wrong value keep a session alive.

**When something goes wrong:**
- **Redis is down: `503 AUTH_UNAVAILABLE`,** in every function. "Not found" would log out everyone during a short outage.
- **A session that can't be read counts as missing,** and we log a warning. This happens with a changed value, with a new encryption key, and when an older version of the gateway stored a session without a field that we need now. The warning doesn't contain the error, because its text can contain a part of the session.
- **Fields that we don't know are ignored.** During a deploy, the old gateway must accept the sessions of the new one.

## Consequences
- **A new encryption key logs everyone out once.** There is no way yet to use an old and a new key together.
- **Every request with a session needs two short calls to Redis,** one to find it and one to extend it.
- **If Redis loses its data, everyone has to log in again.** Nothing else is lost.
- **Changing the session's fields:** a new required field logs out everyone who is logged in. An optional one doesn't.
- **Redis must run without cluster mode.** A cluster spreads the keys over several servers, and a `MULTI` block can't use keys on different ones. This matters when ElastiCache is set up (M16).

**What the next PRs must do:**
- **Login:** read the encryption key from the config, as a required value.
- **Token refresh:** write the session back only if it still exists (`SET` with `XX` and `KEEPTTL`), for the same reason as with `EXPIRE`. If Cognito refuses the refresh token, end the session.
- **Password change and reset:** also cancel the refresh tokens in Cognito (`GlobalSignOut`), see the weakness below.

**A weakness we accept:** a thief logs in with the old password in the same moment as Ann changes it. If Cognito checked the password just before the change, and we store the session just after "log out everywhere", the thief stays logged in. Once the refresh token is cancelled in Cognito, that lasts until the access token expires, at most an hour.

## Alternatives considered
- **A Redis hash instead of JSON:** it can change one field alone. But we always read the whole session, and `HSET` creates a key that doesn't exist. A token refresh after a logout would then create half a session that never expires.
- **No encryption:** simpler, with one secret less. Redis has a password and is not reachable from outside. But the tokens would be readable in every backup and debugging tool, and the encryption is one small file.
- **Our own `SESSION_UNAVAILABLE` error code:** more exact, but the frontend would do the same as with `AUTH_UNAVAILABLE`: ask the user to try again later.
- **Find the user's sessions by looking through all keys:** no set to keep up to date. But the sessions are encrypted, so we would have to read and decrypt those of all users.
- **Sessions in PostgreSQL:** they would survive a loss of Redis. But every request would need the database, only to avoid a new login after something that rarely happens.
- **A library such as `express-session`:** it does cookies and storage. But it knows nothing about sets per user or a fixed end after 365 days. It also writes a changed session back at the end of a request, without checking that it still exists, which could bring a deleted one back.
