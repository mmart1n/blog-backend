# Auth: sessions, tokens, cookies, CSRF and Cognito

Interview preparation: the ideas first, then the attacks they must survive, then Cognito, then how
this project puts them together. Linked words are explained in the [glossary](glossary.md).

> The Cognito facts were checked against the AWS developer guide, and the JWT example was run on
> Node 24 (December 2026). Section 7 describes the approved M5 design, not finished code. It gets
> updated, with the pitfalls we hit, at the end of M5.

**Too much for one sitting?** Read it in three parts: sections 1 to 4 (how a login is remembered),
section 5 (the attacks), sections 6 to 8 (Cognito and our design). Section 9 is for revision.

## 1. The problem: HTTP forgets you

Ann logs in to the blog. A second later her browser asks for the list of posts. For the gateway,
those are two unrelated requests: HTTP carries no memory from one to the next. So every request
after the login must carry something that proves "this is still Ann".

This document is about that something: what it is, where the browser keeps it, how it is stolen or
misused, and how it ends.

Two words that sound alike and are asked about in every interview:

- **[Authentication](glossary.md#authentication)**: who are you? Ann proves it with her email and
  password. When it fails, the answer is `401`.
- **[Authorization](glossary.md#authorization)**: what may you do? Ann may edit her own comment,
  not Bob's. When it fails, the answer is `403`.

The status names don't help: `401` is called "Unauthorized", but it means "not authenticated".

## 2. Cookies

A **[cookie](glossary.md#cookie)** is a small named value that a server asks the browser to keep.

1. The gateway answers a request with a header: `Set-Cookie: theme=dark`.
2. The browser stores it, together with the site it came from.
3. On every later request to that site, the browser adds `Cookie: theme=dark` **by itself**. No
   JavaScript is involved.

Remember "by itself". It makes cookies convenient, and it is also what makes the CSRF attack in
section 5 possible.

### The attributes

`Set-Cookie` can carry rules for the browser:

| Attribute | What the browser does | What it protects against |
|---|---|---|
| `HttpOnly` | Hides the cookie from JavaScript (`document.cookie`) | A malicious script can't copy it |
| `Secure` | Sends it only over HTTPS | Someone on the same Wi-Fi can't read it |
| `SameSite=Lax` | Doesn't send it with a write that comes from another site. Does send it when the user follows a link to us | Most CSRF |
| `Path=/` | Sends it for every path of the site | |
| `Domain=example.com` | Also sends it to every subdomain. Without it: only the exact host | Leaving it out is the stricter choice |
| `Max-Age=86400` | Keeps it for that many seconds. `0` deletes it | |

### Cookies that end with the browser

Without `Max-Age` (or the older `Expires`), a cookie is a **session cookie**: the browser drops it
when it closes. With `Max-Age` it is a **persistent cookie** and survives a restart. That is what a
"remember me" checkbox usually switches.

One catch: a browser set to "continue where you left off" may restore session cookies too. So the
server must have its own time limit, and never rely on the browser forgetting.

Careful with the word: a "session cookie" (lifetime) and a "session id cookie" (its content) are two
different things. The second can be either kind.

### The `__Host-` prefix

**The problem: a subdomain can set cookies for its neighbours.** Say our blog is at
`blog.example.com`, and the same company has an old, forgotten site at `old-shop.example.com`. Bob
hacks the old shop. Our blog is not hacked.

Suppose our session cookie had the plain name `sid`:

1. Bob logs in to the blog with his own account. His session id is `bob123`.
2. Ann visits the hacked old shop. It answers with `Set-Cookie: sid=bob123; Domain=example.com`.
3. `Domain=example.com` means "send this to every site under `example.com`". The browser allows it,
   because the old shop is one of them.
4. Ann opens the blog. Her browser sends `Cookie: sid=bob123`.
5. The blog finds Bob's session. Ann is now using **Bob's account** without knowing it, and Bob can
   read whatever she writes there.

The blog can't notice this. The browser sends only the name and the value, never who set the cookie.

**The fix is in the name.** Browsers have a built-in rule: a cookie whose name starts with `__Host-`
is accepted only if it is `Secure`, has `Path=/` and has **no `Domain`**. A cookie without `Domain`
goes back only to the exact host that set it. So with the name `__Host-sid`, Bob has two options, and
both fail:

- **With `Domain=example.com`:** this breaks the rule, so the browser throws the cookie away.
- **Without `Domain`:** the browser accepts it, but sends it only to `old-shop.example.com`, never to
  the blog.

So when the blog receives a cookie named `__Host-sid`, it knows that the blog itself set it. The
prefix does nothing on the server; it is only a name that makes the browser apply stricter rules.

## 3. Sessions

A **[session](glossary.md#session)** is a record about a logged-in user, kept **on the server**. The
browser gets only a long random number, the session id.

Think of a cloakroom. You hand over your coat and get a ticket with a number. The ticket says
nothing about you or the coat, but the cloakroom can find your coat with it.

### The full story

1. Ann sends her email and password.
2. The gateway checks them and creates a random session id, say `k3J9...`.
3. It stores a record in Redis under that id: user Ann, role `user`, logged in at 10:00.
4. It answers with `Set-Cookie: __Host-sid=k3J9...; HttpOnly; Secure; ...`.
5. Ann's browser asks for something. The cookie comes along.
6. The gateway looks up `k3J9...` in Redis, finds Ann, and handles the request as Ann.
7. Ann logs out. The gateway deletes the record. The cookie, even a stolen copy, now opens nothing.

Step 7 is the big strength of sessions: **they can be ended at any moment**.

### Why in Redis and not in the gateway's memory

With two gateway instances, Ann may log in on instance 1 and send the next request to instance 2,
which has never heard of her. And a restart would log everyone out. A shared store solves both. Redis
suits it because it is fast and deletes expired keys by itself ([TTL](glossary.md#ttl)).

### How long a session lives

There are two clocks:

- **Idle timeout:** ends a session that is not used. Ours is 24 hours, or 30 days if Ann ticked
  "remember me" at the login. Every request from her starts it again. This is also called a
  **sliding** expiry.
- **Absolute timeout:** ends a session at a fixed time after the login, however active it is. Ours
  is 365 days.

Why both? The idle timeout covers a forgotten login on a shared computer. But an attacker with a
stolen session id can keep it alive forever by sending a request each day. The absolute timeout ends
that too.

Why doesn't everyone get the 30 days? Say Ann logs in on a library computer and forgets to log out.
With 24 hours, she is logged out if nobody uses the page until the next evening. With 30 days,
someone could open the page weeks later and still be Ann. So only people who ask for it, on their own
device, get the longer time.

### Storing the session id safely

- **It must be random and long.** With ids like `1001`, `1002`, anyone could try the neighbours. We
  use 32 random bytes from `node:crypto`, never `Math.random()`, whose output can be predicted.
- **Redis stores a hash of it, not the id.** A [hash function](glossary.md#hash-function) turns the
  id into another value that can't be turned back. If someone sees the list of Redis keys (in a log
  or a debugging tool), they can't put those keys into a cookie.

A follow-up question interviewers like: *why is a fast hash (SHA-256) fine here, when passwords need
a slow one?*

A hash can't be turned back, but it can be **guessed**. Say Bob steals a list of hashes:

1. He takes a likely value, for example `martin123`.
2. He hashes it himself and compares the result with the stolen hash.
3. If they are equal, he has found the value. If not, he tries the next one.

So the question is how many guesses he needs, and how long each one takes.

- **Passwords need few guesses.** People pick words, names and dates, and lists of a billion common
  passwords exist. SHA-256 is made to be fast: a graphics card computes billions per second, so the
  whole list takes about a second. A slow hash (bcrypt, scrypt, Argon2) is slow on purpose. At 0.1
  seconds per guess, the same list takes about 3 years. Ann doesn't notice 0.1 seconds at login.
- **Our session id needs too many guesses.** It is 32 random bytes, so there is no list of likely
  values. Bob would have to try all of them, about 10^77 (a 1 with 77 zeros). Even at billions per
  second, that takes far longer than the universe has existed.

Slowness protects values that are easy to guess. A session id isn't, so a slow hash would add nothing
except a delay, and we would pay it on **every request**, not only at login.

### Encrypting what is in the session

The hash protects the session **id**. But the session itself contains Ann's Cognito tokens, and
someone who can read Redis, or a backup of it, could take them. So we encrypt the session.

**Hash or encryption?** The question is whether we need the value again:

| | Hash | Encryption |
|---|---|---|
| Can it be turned back? | No, by nobody | Yes, by whoever has the key |
| We use it for | The session id: we only compare it | The session: we need the tokens again |

We use **AES-256-GCM**. Its name has three parts:

- **AES** is the encryption. Alone, it works on exactly 16 bytes.
- **256** is the length of the key in bits (32 bytes).
- **GCM** is the rule for using AES on a longer text. It also adds a **seal**, called the auth tag. If
  someone changes one byte, the seal no longer fits, and decrypting fails.

Encrypting and noticing changes in one step is called **authenticated encryption**. Older modes such
as CBC only encrypt: a changed text would be decrypted to something wrong, and nobody would notice.

What we store is one text with three parts:

```
IV (12 bytes) | auth tag (16 bytes) | encrypted session
```

The encryption key is not one of them. Three values are easy to mix up here:

| | Encryption key | IV | Auth tag |
|---|---|---|---|
| Size | 32 bytes | 12 bytes | 16 bytes |
| What it does | Locks and unlocks the session | Makes the same text look different each time | Shows whether the stored value was changed |
| Secret? | **Yes** | No | No |
| How many | One for all sessions | A new random one per encryption | A new one per encryption, calculated by GCM |
| Where it is | Only in the gateway's config | In Redis | In Redis |

Someone who steals everything in Redis has the IV and the auth tag, but can't read a session without
the key.

- **The IV** (initialization vector) is a random value, new each time. It makes the same text look
  different every time, and it is not secret. Using the same IV twice with one key breaks GCM.
- **The auth tag** is the seal from above: a short check value that GCM calculates from the key, the IV
  and the encrypted text. When the gateway decrypts, GCM calculates it again and compares it with the
  stored one. If they differ, `decipher.final()` throws, and we treat it as "no session". That happens
  when someone changed the value in Redis, and also when the gateway has another key than the one the
  session was encrypted with. Bob can't make a fitting tag for a changed session, because he would
  need the key for that.
- **The key** is in the gateway's config, never in Redis. If it changes, the old sessions can't be read
  anymore, and everyone logs in again.

**One more attack.** Bob can write to Redis. He can't read the admin's session, but he can **copy** it
over his own. With the encryption alone, the seal would still fit, and the gateway would take him for
the admin. Against this, GCM accepts an extra text that becomes part of the seal without being stored
(AAD, additional authenticated data). We pass the hash of the session id. So a session only works
under the Redis key it was made for, and Bob's copy is refused.

**But Bob can see the admin's hash too.** It is in the name of the Redis key, `session:<hash>`, and in
the admin's set of sessions. That doesn't help him, because the hash is not a secret:

- **He can't decrypt with it.** Only the encryption key does that, and it is not in Redis. The hash is
  just the label that the session was sealed with.
- **He can't log in with it.** If he puts the hash in his cookie, the gateway hashes it once more and
  looks for a key that doesn't exist. He would need the session id itself, which only the admin's
  browser has.
- **He can't choose which hash is used for the check.** The gateway calculates it from his own cookie,
  so for his copy it is always his hash, never the admin's.

What Bob can still do is damage: delete sessions, so that people are logged out, or put an old copy of
a deleted session back under its own key. Encryption doesn't prevent that. So Redis also needs a
password and must not be reachable from outside.

## 4. Tokens and JWT

The other way to remember Ann: put the facts about her **into** the thing the browser carries, and
sign it so nobody can change it. The usual format is a **[JWT](glossary.md#jwt)** (JSON Web Token).

If a session id is a cloakroom ticket, a JWT is a passport. It says who you are, any border guard can
check that it is genuine, and nobody has to call the office that issued it.

### What is inside

A JWT is three parts with dots between them:

```
eyJhbGciOiJSUzI1NiJ9 . eyJzdWIiOiJhbm4iLCJjb2du... . Fy5ksxAEC73shvGG...
header                 payload                       signature
```

- **Header:** which algorithm signed it.
- **Payload:** the facts, called **[claims](glossary.md#claim)**. Common ones: `sub` (subject, the
  user's id), `iss` (issuer, who made the token), `aud` (audience, which app it is for), `exp`
  (when it expires).
- **[Signature](glossary.md#signature):** proof that the issuer wrote exactly this header and
  payload.

The first two parts are only **encoded** (base64url), not encrypted. Anyone who has the token can
read them, so a JWT must never contain a secret.

### Signing and checking

Reading a token needs no key at all. Checking the signature answers a different question: **did Cognito
really write this, and has nobody changed it since?** The answer is only yes or no.

1. **Cognito signs.** It makes a hash of the header and payload, and turns that hash into the
   signature with its **private key**, which only Cognito has.
2. **The gateway checks.** It makes the same hash itself from the header and payload it received.
   Then it uses the **public key** to test whether the signature belongs to that hash.
3. If Ann changed `user` to `admin`, the hash is different, the signature no longer fits, and the
   gateway refuses the token.

Ann can't make a new signature that fits, because that takes the private key. The public key can only
check, so it is safe to give to everyone. Cognito publishes it at a public address, as a list called
**[JWKS](glossary.md#jwks)** (JSON Web Key Set).

Try it, in a file such as `jwt-try.mjs`, with plain Node and no packages:

```js
import { generateKeyPairSync, sign, verify } from 'node:crypto';

// Cognito has the private key. Everyone may have the public one.
const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
});

const encode = (value) =>
  Buffer.from(JSON.stringify(value)).toString('base64url');

// 1. Cognito makes the token.
const content = `${encode({ alg: 'RS256' })}.${encode({ sub: 'ann', 'cognito:groups': ['user'] })}`;
const signature = sign('sha256', Buffer.from(content), privateKey);
const token = `${content}.${signature.toString('base64url')}`;
console.log(token);

// 2. Anyone can read it. No key needed.
const [header, payload, sig] = token.split('.');
console.log(Buffer.from(payload, 'base64url').toString());
// {"sub":"ann","cognito:groups":["user"]}

// 3. The gateway checks the signature with the public key.
const isValid = (h, p, s) =>
  verify('sha256', Buffer.from(`${h}.${p}`), publicKey, Buffer.from(s, 'base64url'));
console.log('original:', isValid(header, payload, sig)); // true

// 4. Ann makes herself an admin and keeps the old signature.
const forged = encode({ sub: 'ann', 'cognito:groups': ['admin'] });
console.log('forged:', isValid(header, forged, sig)); // false
```

In real code a library does this (`jose` in this project), because the signature is only the first
check. A correct check also covers:

- `iss`: did **our** user pool make this token?
- `exp`: is it still valid?
- the app it was made for (`aud`, or `client_id` in Cognito's access tokens);
- the kind of token (`token_use` in Cognito): an ID token must not pass as an access token;
- the algorithm: we say which one we accept. Trusting the token's own `alg` header led to famous
  attacks, where the token simply claimed `"alg": "none"`.

### The weakness: a JWT can't be taken back

A service that checks a JWT with the public key asks nobody else. So if Ann logs out, or the admin
blocks her, a copy of her token **keeps working until `exp`**. The passport is still genuine; the
border guard doesn't know it was reported stolen.

The usual answer is to use two tokens:

- **[Access token](glossary.md#access-token):** sent with API calls, and short-lived (an hour here).
- **[Refresh token](glossary.md#refresh-token):** long-lived, and sent only to the issuer, to get a
  new access token. The issuer keeps a record of it, so it **can** be cancelled.

After a cancelled refresh token, the damage lasts at most until the current access token expires.

### Sessions and JWT compared

| | Session id | JWT |
|---|---|---|
| What the browser holds | A random number | The facts, signed |
| Checking it | One lookup in the store | A calculation, no lookup |
| Ending it at once | Delete the record | Not possible without a lookup of some kind |
| Changing a role | Works on the next request | Works when the next token is issued |
| Many services | Each needs access to the store | Each needs only the public key |
| Size | About 50 bytes | Often 1 KB or more, on every request |

Neither is "more modern" or "more secure". Sessions fit between a browser and one server. JWTs fit
between services. **We use each where it fits**, as the next part shows.

### Where should a browser app keep its tokens?

A common question for Angular developers. The options:

- **`localStorage`:** simple, but every script on the page can read it. One malicious script, for
  example in a hacked npm package, sends the token away, and the attacker uses it from their own
  machine.
- **A variable in memory:** harder to find, but still reachable by a script on the page, and gone
  after a reload.
- **Not in the browser at all.** The server keeps the tokens in the session, and the browser gets
  only an `HttpOnly` cookie.

The last one is called **[BFF](glossary.md#bff)**, backend for frontend, and it is what we do: the
gateway plays that role.

```
browser  --- cookie with the session id --->  gateway  --- access token (JWT) --->  users, blog
                                                 |
                                              Redis: session -> user, roles, tokens
```

## 5. The attacks

### XSS: a foreign script runs on our page

**[XSS](glossary.md#xss)** (cross-site scripting). Bob writes a comment containing
`<script>...</script>`, and the page shows it as HTML instead of text. Now Bob's script runs in the
browser of everyone who reads it, with the same rights as our own code.

Both sides prevent it, each where it can:

- **The frontend shows text as text.** This is the main defence for plain text such as comments.
  Angular does it for `{{ comment }}`, and it also cleans HTML bound with `[innerHTML]`. The places to
  watch are the ones that go around Angular: `bypassSecurityTrustHtml`, and setting
  `nativeElement.innerHTML` yourself.
- **The backend cleans HTML before storing it.** Posts are real HTML from an editor, so they can't be
  shown as plain text. The blog service runs them through a **sanitizer**, which keeps an allowed list
  of tags (`<p>`, `<strong>`, `<a>`) and removes the rest, such as `<script>` and `onerror=`. Then
  every frontend that shows the post gets clean HTML, also one that forgets to protect itself.
- **The browser refuses scripts that are not on our list.** That list is called a Content Security
  Policy (CSP), explained next.

**CSP, a guest list for scripts.** Normally a browser runs every script it finds in a page. It can't
know that one of them came from Bob's comment. So the server sends a list along with the page, as a
response header:

```
Content-Security-Policy: script-src 'self'
```

This means "run only script files that come from our own address". Now suppose a mistake in our code
lets Bob's comment into the page as HTML:

| In the page | Without CSP | With this CSP |
|---|---|---|
| `<script src="/main.js">`, our app | Runs | Runs: it comes from our address |
| `<script>steal()</script>`, written inside the page by Bob | Runs | Blocked: it is not a file from our address |
| `<script src="https://evil.example/x.js">` | Runs | Blocked: another address |
| `<img src="x" onerror="steal()">` | Runs | Blocked: code inside an attribute |

The bug is still there and must be fixed, but Bob gains nothing from it. If we need a script inside
the page ourselves, the server marks it with a random value that is new for every page (a **nonce**),
and puts the same value in the header. Bob can't guess it.

**Who sends the header?** Whoever sends the **HTML page**, because the browser applies the list to
that page. For us it is the Angular SSR server, so it belongs to the frontend repo. The gateway sends
a CSP too (from `helmet`), but its answers are JSON, not pages, so that one doesn't protect the
Angular app.

Then there is **limiting the damage**, if all of that fails: `HttpOnly` means the script can't
**copy** the session id. It can still send requests from Ann's page while that page is open. So
`HttpOnly` reduces the damage; it doesn't fix XSS.

A common mistake is to escape plain text in the backend before storing it (`<` becomes `&lt;`). The
frontend escapes it again, and readers see `&lt;` on the page. Store comments as they were written,
and escape them where they are shown.

### CSRF: another site uses your cookie

**[CSRF](glossary.md#csrf)** (cross-site request forgery). Remember that the browser adds cookies by
itself.

1. Ann is logged in to the blog.
2. In another tab she opens `evil.example`.
3. That page contains a hidden form that posts to `https://blog.example/api/v1/account/delete`, and
   submits it with JavaScript.
4. The browser sends the request and, without protection, **adds Ann's cookie**.
5. The gateway sees a valid session and deletes her account.

`evil.example` never saw the cookie and can't read the answer. It didn't need to: the request itself
did the damage. That is why CSRF is about **writes**, and why a `GET` must never change anything.

Three defences. We use all of them, because each has a gap:

| Defence | How it works | Its gap |
|---|---|---|
| `SameSite=Lax` | The browser doesn't send the cookie with a write from another site | "Site" includes subdomains: `old-shop.example.com` counts as the same site as `blog.example.com` |
| `Origin` check | The browser says which page sent the request, and a page can't fake it. We accept only our own | Trusts one header alone |
| CSRF token | A random value the page must send back in a header (below) | The FE must take part |

**How our CSRF token works.** At login the gateway sets a second cookie, `__Host-csrf`, which
JavaScript **can** read. For every write, the Angular app copies its value into the `X-CSRF-Token`
header. The gateway compares the header with the value stored in the session.

`evil.example` can make the browser *send* our cookies, but it can't *read* them, because a page can
only read its own site's cookies. So it doesn't know what to put into the header.

**What do we compare the header with?** There are two ways, and interviewers may ask for the names:

- **Double-submit cookie** (the simple way): the server stores nothing. It only checks that the
  cookie and the header are **equal to each other**.
- **Synchronizer token** (the strict way): the server remembers the value it gave out, and checks
  against **that**.

The simple way has a hole. Suppose Bob can plant a cookie in Ann's browser, as the hacked old shop did
in [section 2](#the-__host--prefix). He plants `csrf=hello` and sends `hello` in his forged request
too. The two are equal, so the server accepts it, although it never gave out the value `hello`.

We use the strict way: at login the gateway saves the value in Ann's session in Redis, say `x7Kp`.
Bob's cookie and header both say `hello`, the session says `x7Kp`, and the request is refused. It
costs us nothing extra, because the gateway reads the session on every request anyway.

(`__Host-` already stops Bob from planting the cookie, and the `Origin` check refuses his request. This
is one more layer, in case one of those fails.)

**CORS is not a CSRF defence.** CORS decides who may *read* an answer. The hidden form above needs
no permission from CORS to *send* its request.

**Can another site send a `GET` with Ann's cookies?** Yes, but only in one way. With `SameSite=Lax`,
the browser decides like this:

| What `evil.example` does | Are Ann's cookies sent? |
|---|---|
| A link to us that Ann clicks, or a redirect to our address | yes, or she would look logged out after every link in an email |
| `fetch('https://blog.example/api/...')` from its page | no |
| `<img src="https://blog.example/api/...">`, or an iframe | no |
| A hidden form with `POST` | no |

After the click, the browser leaves `evil.example` and shows our page to Ann, so the attacker doesn't
see the answer. And a read changes no data, so there is nothing to gain. A route such as
`GET /posts/5/delete` would break this: one click on a link by the admin, and the post is gone. The
`Origin` check and the CSRF token would not help, because both skip reads.

Our `GET` does have one small effect: it extends the session (`touch`). An attacker gains nothing from
that, because Ann just stays logged in a little longer.

### Login CSRF: logged in as the attacker

`evil.example` submits **our login form with Bob's email and password**. Ann is now logged in as Bob
without noticing. If she writes something private, Bob can read it in his account.

The CSRF token can't help here, because before the login there is no session to compare with. The
`Origin` check can, so it runs on every write, login included.

### Session fixation: the attacker chooses your session id

Many sites give every visitor a session id **before** they log in, for example to remember a shopping
cart. Suppose such a site keeps the same id after the login:

1. Bob opens the site without logging in. He gets the session id `abc`. It belongs to nobody yet.
2. Bob plants the cookie `sid=abc` in Ann's browser, for example through the hacked old shop from
   [section 2](#the-__host--prefix).
3. Ann logs in with her own password. The site keeps her id and notes: "`abc` is now Ann".
4. Bob still has `abc` in his own browser. He reloads the page and is **in Ann's account**.

Bob never stole anything. He chose the id in advance and waited for Ann to make it valuable. That is
**[session fixation](glossary.md#session-fixation)**.

**The cure:** create a new session id at every login. In step 3, Ann gets a new id, `x9Q2`, which Bob
has never seen. His `abc` still belongs to nobody.

We do that, and we also don't create sessions before the login, so there is no `abc` to begin with.

Don't confuse it with the story in section 2, which starts the same way. There, Bob plants the id of
**his own logged-in** session, and Ann ends up in Bob's account. Here he plants an **empty** one, and
Bob ends up in Ann's account.

### Guessing passwords

- **[Brute force](glossary.md#brute-force):** many passwords against one account.
- **[Credential stuffing](glossary.md#credential-stuffing):** email and password pairs stolen from
  other sites, tried on ours. It works because people reuse passwords.

The defence is a strict limit on login attempts, counted **per IP address and per email**. Per IP
alone misses an attacker with thousands of addresses. Per email alone misses one who tries a single
password against thousands of accounts.

The limit per email has a price: Bob can use up Ann's attempts on purpose and block her for 15
minutes. We accept that; the alternative is unlimited guessing.

### User enumeration: finding out who has an account

If login says "no such user" for one email and "wrong password" for another, Bob can check a whole
list of emails. He learns who is registered, which is private in itself and helps the next attack.
This is **[user enumeration](glossary.md#user-enumeration)**.

The defence is to give the same answer both times: "wrong email or password", and "if this address
has an account, we sent a code". Register and forgot password need the same care, and they are the
ones people forget.

## 6. Cognito

### What it is

Amazon **Cognito** is a managed **[identity provider](glossary.md#identity-provider)**: a service
that stores users and checks their passwords. If you know Keycloak, it has the same job. AWS runs it,
so there is no server to look after, but there is also less to configure.

**What it does for us:** stores the passwords (hashed), sends the codes by email, locks out
suspicious attempts, and issues signed tokens. We never store a password, so we can't leak one.

**What it doesn't do:** our sessions, cookies, CSRF checks or "may Ann edit this comment".

### The words

| Cognito | Meaning | In Keycloak |
|---|---|---|
| **[User pool](glossary.md#user-pool)** | One directory of users, with its password rules | Realm |
| **[App client](glossary.md#app-client)** | One application that may use the pool. Has an id, and optionally a secret | Client |
| Group | A named set of users. Appears in the token as `cognito:groups`. Ours: `admin` | Role or group |
| Attribute | A field on a user: `email`, `given_name`, `family_name` | User attribute |
| `sub` | The user's id, which never changes. Always store this, not the email, which can change | `sub` |

**An app client is an entry in Cognito's settings, not a program.** It says "this application may use
this user pool", and it holds that application's rules: its id, its secret, how long its tokens live,
and which ways of logging in it may use. One user pool can have several, for example:

| App client | Used by | Secret? |
|---|---|---|
| `blog-gateway` | Our gateway | Yes, a server can keep one |
| `blog-mobile` (if we ever had an app) | The phone app | No, anyone can look inside a phone app |

Ann would have one account and could log in through both. We have only the first one.

### The three tokens

A successful login returns:

| Token | Question it answers | Is it a JWT we can read? | How the gateway uses it | Lives |
|---|---|---|---|---|
| **[ID token](glossary.md#id-token)** | Who logged in? (id, email, names) | Yes | Reads the email and names once, at login, for `user-info` | 1 hour |
| **Access token** | May this call be made for Ann? (id, groups, **no email**) | Yes | Sends it along when it calls the users and blog services, and Cognito | 1 hour |
| **Refresh token** | May I have new tokens? | No, only Cognito can read it | Sends it to Cognito when the access token is about to expire | 365 days |

**Is the session made from the access token?** No. The gateway creates the session itself, with a new
random id, and puts the tokens **into** it:

```
Redis, under the hash of the session id:
  user:          id, email, names, groups     <- read from the tokens at login
  csrf value:    x7Kp...                      <- random, made by the gateway
  access token:  eyJ...                       <- from Cognito
  refresh token: eyJ...                       <- from Cognito
```

The browser gets only the session id and the CSRF value.

**Why two lifetimes?** The access token is sent around and can't be cancelled, so it lives only an
hour. The refresh token goes only to Cognito and can be cancelled, so it may live long. After an hour
the gateway quietly gets a new access token, and Ann doesn't log in again.

**Why 365 days?** Cognito allows from 60 minutes to 10 years, and 30 days is the default. We chose 365
days. After that the gateway can't get new access tokens, so Ann must log in again. That is where the
absolute limit of our sessions comes from.

A common mistake is to send the ID token to an API. It is meant for the app that logged the user in.

### The calls we use

Each is one command of the official Node package, `@aws-sdk/client-cognito-identity-provider`:

| Command | What it does |
|---|---|
| `SignUp` | Creates an unconfirmed user and emails a code |
| `ConfirmSignUp` | Checks the code. Now the user can log in |
| `ResendConfirmationCode` | Sends a new code |
| `InitiateAuth` with `USER_PASSWORD_AUTH` | Login: email and password in, three tokens out |
| `InitiateAuth` with `REFRESH_TOKEN_AUTH` | Refresh token in, new access and ID tokens out |
| `ChangePassword` | Needs the access token and the old password |
| `ForgotPassword`, `ConfirmForgotPassword` | Emails a reset code, then sets the new password |
| `RevokeToken` | Cancels one refresh token: logout on one device |
| `GlobalSignOut` | Cancels all of the user's tokens. Needs the user's access token |
| `AdminGetUser` | Looks a user up by email. Needs AWS credentials, not a user's token |

A login looks like this (shortened):

```ts
const cognito = new CognitoIdentityProviderClient({ region: 'eu-central-1' });

const result = await cognito.send(
  new InitiateAuthCommand({
    ClientId: clientId,
    AuthFlow: 'USER_PASSWORD_AUTH',
    AuthParameters: { USERNAME: email, PASSWORD: password, SECRET_HASH: secretHash },
  }),
);
// result.AuthenticationResult has AccessToken, IdToken and RefreshToken
```

A failed call throws an error, and its `name` says why: `NotAuthorizedException`,
`UserNotConfirmedException`, `CodeMismatchException`, `ExpiredCodeException`.

**`SECRET_HASH`: proof that the call comes from our gateway.** Cognito's login address is open to the
whole internet, because mobile apps call it directly. A login call needs only an email, a password and
the client id. So picture this:

1. Our gateway allows 5 login attempts per 15 minutes.
2. Bob finds out our client id. It is not a secret: it is written inside every access token, for
   example.
3. Bob doesn't use our gateway at all. He sends his guesses **straight to Cognito**, and our limit
   never sees them. Only Cognito's own protection is left.

The cure is to give the app client a **secret**, a long random password for the gateway itself, which
only Cognito and the gateway know. From then on, Cognito refuses a login without proof of that secret.

The proof is the `SECRET_HASH`. The gateway doesn't send the secret itself. It mixes the username and
the client id with the secret into a hash:

```ts
const secretHash = createHmac('sha256', clientSecret)
  .update(username + clientId)
  .digest('base64');
```

Cognito makes the same calculation and compares. Bob knows the email and the client id but not the
secret, so he can't produce the right hash, and Cognito refuses him before it looks at the password.

**Which calls need it?** The rule: every call needs *some* proof that Cognito can check.

- **Calls without an access token need the `SECRET_HASH`:** register, confirm the email, login, forgot
  password, token refresh. Ann isn't logged in yet, or her access token has expired, so the hash is
  the proof that the call comes from our gateway.
- **Calls with Ann's access token don't:** change password, log out everywhere. The access token is
  the proof. Cognito signed it itself, and gave it out only after a login that had the right hash.

### Two-factor authentication (2FA)

We don't use it in this project, but it is very common today, and interviewers ask about it.

**The problem.** Ann uses the same password on our blog and in an old shop. The shop is hacked, and
Bob now has her password. For us, Bob's login looks exactly like Ann's.

**The idea.** Ask for two proofs of **different kinds**, because a thief rarely gets both:

- something you **know**: a password
- something you **have**: your phone
- something you **are**: your fingerprint or your face

A password plus a secret question is not 2FA, because both are things you know. **MFA** (multi-factor
authentication) means "two or more", so 2FA is one kind of MFA.

**The usual ways:**

| Way | What Ann does | Weak point |
|---|---|---|
| Code by email | Types the code from the email | Whoever can read her emails can often reset her password too |
| Code by SMS | Types the code from the SMS | Bob can trick the phone company into moving her number to his SIM card |
| Authenticator app | Types the code that the app shows | A fake page can ask her for the code |
| Passkey | Uses her fingerprint or face | She needs another way in if she loses the device |

#### The authenticator app (TOTP)

This is a separate app on Ann's phone, such as Google Authenticator. It is not our Angular app. TOTP
means "time-based one-time password".

**Setup, once.** Ann is already logged in:

1. Cognito makes up a random text, the **secret**, for example `K7QX...`. Every user gets their own.
   If all users shared one, Bob's app would show Ann's codes too.
2. Our page on Ann's laptop shows the secret as a QR code, and she scans it with her phone. If our
   page is open on the phone itself, she taps a link or copies the secret into the app.
3. Ann types the first code from the app into our page, and Cognito checks it. The app and Cognito
   never talk to each other, so this is how we know that both have the same secret. Without this step,
   a failed scan would lock her out at the next login.

**Where does the code come from?** From an **[HMAC](glossary.md#hmac)**: a calculation that mixes a text with a secret.
The same input always gives the same result, and without the secret nobody can calculate it. Here the
text is the current time, rounded down to 30 seconds, and the result is shortened to 6 digits:

```
Ann's app:  HMAC(K7QX..., 10:15:30)  ->  482913
Cognito:    HMAC(K7QX..., 10:15:30)  ->  482913    the same, so the code is right
```

At 10:16:00 the time in the calculation changes, so the code changes too. The secret stays the same.

**Who cancels the old code?** Nobody. No code is stored anywhere. Cognito calculates the right one at
the moment Ann sends hers, and an old code simply doesn't match anymore:

```
10:15:40  Ann sends 482913    Cognito calculates 482913    OK
10:17:00  Bob sends 482913    Cognito calculates 700254    refused
```

So both clocks must be about right. Servers usually also accept the code from one step before or
after, for phones that are a little off.

**Is it offline?** Only creating the code is: the app needs the secret and a clock, nothing else. The
login itself always needs internet. That helps when Ann is abroad: her laptop is on the hotel's Wi-Fi,
and her phone has no connection. An SMS might not reach her, but the app still shows the right code.

#### Logging in with a code

The login takes two calls to Cognito instead of one. This is the same for the app, SMS and email:

1. `InitiateAuth` with the email and the password. If they are right, Cognito sends **no tokens**
   yet. It answers with a **challenge**, which means "now I want the code", and with a text called
   `Session`, which means "this person has passed step 1".
2. Angular asks Ann for the code.
3. `RespondToAuthChallenge` sends the code and the `Session` text. Now the three tokens come back, and
   the gateway creates the session.

Between the two calls Ann is **not logged in**. If her internet is gone for longer than a few
minutes, the `Session` text expires, and she starts again with her password.

**A classic mistake** on sites that check passwords themselves: they create the session after the
password and then only *show* the page that asks for the code. Bob ignores that page, calls the API
directly, and is in. With Cognito this can hardly happen, because without the second call there are no
tokens to put into a session.

The code also needs its own strict rate limit: 6 digits are only a million possibilities.

#### Passkeys

A passkey is a **key pair**, like the one that signs a JWT ([section 4](#signing-and-checking)). The
private key stays with Ann, on her device or synced by Apple or Google. Cognito gets only the public
key.

**Setup, once.** Ann is logged in and clicks "Add a passkey":

1. The gateway asks Cognito to start, and Cognito sends back the options, with a random text in them.
2. Angular calls a function of the browser: `navigator.credentials.create(...)`.
3. The browser hands over to the phone's system (iOS or Android), which shows its own fingerprint or
   face window.
4. The phone's system creates the key pair, only for our domain. The public key goes through Angular
   and the gateway to Cognito.

**Every login.** Ann needs no password and no code. These are two separate ways to log in:

```
App, SMS or email:  email  ->  password  ->  code  ->  logged in
Passkey:            email  ->  fingerprint         ->  logged in
```

The passkey way, step by step:

1. Ann types her email. The gateway starts a login, and Cognito creates a **new** random text.
2. Angular passes it to `navigator.credentials.get(...)`.
3. The phone's system asks for the fingerprint, which **unlocks the private key**, and signs the text.
   Angular sees only the finished signature. The fingerprint never leaves the phone.
4. The signature goes through the gateway to Cognito, which checks it with the public key and sends
   the tokens.

The text is new each time, so an old signature that Bob copied is useless.

**Then why have a password at all?** With passkeys, a site doesn't need one, and some new sites have
none. Most sites keep it for two reasons: users already have one, and it is a way in when the passkey
is not there, for example on a friend's computer or after losing the phone. The price: as long as the
password still works alone, Bob can ignore the passkey and try the password. So an account is only as
safe as its weakest way in. Such a site should ask for a code after the password, or remove the
password and use another way back in, such as recovery codes.

So a fingerprint is not a separate way to log in to a website. It is the lock on the passkey. That is
also why a passkey can count as two factors: the device is something Ann has, and the finger is
something she is. A **security key** is the same idea as a small USB device.

**Why is a passkey safer than a code?** Bob builds a copy of our login page at `b1og.example`. Ann
types her password and her code there, and Bob's server passes both on to the real site within
seconds. Bob is in. This is **phishing**, and no typed code protects against it. A passkey belongs to
one domain: at `b1og.example`, Ann's browser doesn't offer it at all.

#### In Cognito, and the price

| Way | Setup | Plan |
|---|---|---|
| Authenticator app | `AssociateSoftwareToken` returns the secret, `VerifySoftwareToken` checks the first code | Any |
| SMS | The phone number must be confirmed | Any, but each SMS costs money |
| Email | The email must be confirmed | Essentials or higher, and it needs SES |
| Passkey | `StartWebAuthnRegistration`, then `CompleteWebAuthnRegistration` | Essentials or higher |

2FA can be off, optional or required for the whole user pool. If it is optional,
`SetUserMFAPreference` turns it on for one user.

The real cost is **lost phones**. Many sites hand out one-time recovery codes during the setup. Without
them, someone must turn 2FA off for the user, after checking who is asking. That check is then the
weakest point: Bob will call, say that he is Ann, and that she lost her phone.

### Things to know

- **Cancelled tokens still pass a local check.** After `GlobalSignOut`, Cognito itself refuses the
  access token, but a service that checks only the signature and `exp` accepts it until it expires.
  It is the JWT weakness from section 4. For us the gateway closes the gap: without a session, it has
  no token to send on.
- **`PreventUserExistenceErrors` doesn't cover everything.** Even when it is on, `SignUp` still
  answers `UsernameExistsException` for a taken email. The gateway has to hide that itself.
- **Cognito's own email sending has a low daily limit.** AWS says it is below what production
  usually needs, so real apps connect SES, the AWS email service. That is a setting on the user pool,
  not code, so we do it only when we deploy to AWS (M16). Locally the emails go to Mailpit.
- **Refresh token rotation:** Cognito can issue a new refresh token on every refresh and cancel the
  old one, so a stolen copy soon stops working. AWS recommends it, and it matters most when the token
  is kept in a browser or a mobile app. We leave it off. Our refresh tokens stay in Redis, and a thief
  would also need the app client's secret to use one. Rotation would add a new way to fail: if the
  gateway crashes after Cognito replaced the token but before Redis saved the new one, Ann is logged
  out. (Our local emulator doesn't support it either, but that is not the reason.)

### Locally: Floci and Mailpit

Floci plays Cognito on your machine. Emails with codes go to **Mailpit**, a fake mailbox with a web
page, so nothing is really sent. The gateway code is the same; only the address in the configuration
changes.

One detail follows from that: the token's `iss` contains Floci's address, not `amazonaws.com`. So the
expected issuer comes from the configuration.

### OAuth 2.0 and OpenID Connect, in short

We don't use this in the project, but interviewers ask about it.

**The problem.** A new app, Planner, wants to show Ann's Google Calendar. The bad way: Ann types her
Google password into Planner. Now Planner can read her emails too, and she can only stop it by
changing her password.

**[OAuth 2.0](glossary.md#oauth-20)** is the standard that solves this. Ann logs in at Google, and
Google gives Planner an access token that is good only for reading the calendar. Planner never sees
the password, and Ann can cancel the token at any time. It is like giving a hotel guest a key card
for one room instead of the master key.

**[OpenID Connect](glossary.md#openid-connect)** (OIDC) adds one thing to OAuth: an ID token that says
**who** the user is. That is what a "Log in with Google" button needs. In short:

- OAuth answers "what may this app do for Ann?"
- OIDC answers "who is this user?"

**How "Log in with Google" works, step by step:**

1. Ann clicks the button on Planner's page.
2. Planner sends her browser to a login page **at Google**.
3. Ann types her password there. Only Google sees it.
4. Google sends the browser back to Planner, with a one-time **code** in the URL.
5. Planner's **server** sends that code to Google and gets the tokens.
6. Planner's server reads from the ID token who Ann is, creates **its own session** for her, and sets
   its own cookie. From here on, everything works as after a normal login.

Google only answers the question "who is this?". It knows nothing about Planner's sessions. And the
browser only carries the code from Google to Planner; it never decides that Ann is logged in.

This is called the **authorization code flow**. Why a code first, and not the tokens at once? URLs end
up in the browser history and in logs. A code there is harmless: it works once and only for a short
time.

**PKCE** (say "pixy") protects the code in case someone does steal it in step 4. In step 2, Planner
makes up a random secret and sends Google only its hash. In step 5, it must show the secret itself. A
thief who has only the code doesn't know the secret, so Google refuses.

**What we do instead.** Ann types her password into **our own** login form. The gateway passes it to
Cognito and gets the tokens back directly, so nobody is redirected.

- **Why that is acceptable:** the blog and its Cognito user pool are both ours. Ann isn't giving her
  password to a stranger, as she would with Planner and Google.
- **What we gain:** our own login page, and fewer steps.
- **What it costs:** our gateway sees the password for a moment, so it must never write it to a log.

If we ever add a "Log in with Google" button, we need the redirect flow, because Ann must never type
her Google password into our form. Cognito would stand in the middle: it talks to Google, creates a
user for Ann in our user pool, and sends the browser back to the gateway with **Cognito's own** code.
The gateway exchanges that code for the same three Cognito tokens as today and creates the session in
Redis. Only the way to get the tokens is new; sessions, cookies, heartbeat and logout stay the same.

## 7. How this project will use it

### What lives where

| Place | What it holds |
|---|---|
| Browser, `__Host-sid` | The session id. `HttpOnly` |
| Browser, `__Host-csrf` | The CSRF value. Readable by JavaScript |
| Redis, one key per session | Encrypted: user id, email, names, role, CSRF value, access and refresh token, login time, "remember me". The key contains the hash of the session id |
| Redis, one set per user | The hashes of that user's session ids (phone, laptop) |
| Cognito | The user, the password, the groups |

### Register

1. Ann sends email, password, first name and last name.
2. The gateway calls `SignUp`. Cognito emails a code.
3. The answer is "check your email", also when the address is already registered.
4. Ann sends the code, and the gateway calls `ConfirmSignUp`. She can log in.

### Login

1. The `Origin` check and the login rate limits run first.
2. The gateway calls `InitiateAuth` and gets three tokens.
3. It checks them against Cognito's public keys and reads the user id, names and groups.
4. It creates a **new** session id and a **new** CSRF value, and stores the session in Redis.
5. It sets both cookies. The tokens stay on the server.

With **remember me** ticked, the cookies are persistent and the idle limit is 30 days. Without it,
they end with the browser, or after 24 idle hours.

### Every request after that

1. No cookies at all: the visitor is anonymous. Reading posts works.
2. Both cookies match the session: the request runs as Ann, and the idle clock starts again.
3. Only one cookie, or a mismatch, or no such session: both cookies are cleared, the session is
   deleted if there is one, and the answer is `401 AUTH_SESSION_INVALIDATED`.
4. For a write, the `X-CSRF-Token` header must match too.

| Who asks | `GET /auth/user-info` | An endpoint that needs a login |
|---|---|---|
| Anonymous | `200` with `user: null` | `401 AUTH_REQUIRED` |
| Logged in | `200` with the user | Works |
| Broken or expired session | `401 AUTH_SESSION_INVALIDATED` | The same `401` |

### Heartbeat

Ann writes a long comment and sends no request for hours. She is active, but the server can't know.
So the page watches for activity (mouse, keyboard, scrolling) and sends `POST /auth/heartbeat` from
time to time. That resets the idle clock.

It is sent **only when there was activity**. A timer that always sends would keep a forgotten tab
logged in forever, and the idle timeout would mean nothing.

### Token refresh

The access token lives one hour, the session much longer. When the token is about to expire, the
gateway uses the refresh token to get a new one. The browser notices nothing.

Two situations need care:

- Ann's page sends five requests at once, and the token has just expired. Only **one** refresh should
  happen, and the others wait for its result.
- Ann logs out while a refresh is running. The refresh must not write the session **back** into Redis
  after it was deleted. So it updates the session only if it still exists.

A refresh also brings the current groups, so a new admin gets the role within an hour.

### Logout, also offline

Online: `POST /auth/logout` deletes the session, cancels the refresh token and clears both cookies.

Offline, Ann presses "Log out" in a train tunnel. The page can't reach the server, and it can't
delete the `HttpOnly` cookie. But it **can** delete `__Host-csrf`:

1. The page deletes `__Host-csrf` and shows Ann as logged out.
2. Later the browser is online and sends any request, with only `__Host-sid`.
3. The gateway sees one cookie without the other, deletes the session and answers `401`.

Until step 2 the session still exists in Redis, but this browser can't use it anymore.

### Log out everywhere, and passwords

The set of session hashes per user makes this possible: read the set, delete each session. Every device
is logged out on its next request.

- **Change password:** needs the current password. Ends the sessions, because someone who changes
  their password may be doing it because of a thief who is already logged in.
- **Reset password:** the same, but Ann has no session and no token at that moment, only an email
  address. The gateway asks Cognito for her user id with `AdminGetUser` and then ends her sessions.

### When something is down

- **Redis is down:** no session can be checked. Reading posts continues as anonymous, and everything
  that needs a login answers `503`. Login is refused too, because its rate limit can't be checked
  ([fail closed](glossary.md#fail-closed)).
- **Cognito is down:** people who are logged in continue until their access token expires. New logins
  get `503`. Calls to Cognito have a timeout and a circuit breaker, see [resilience.md](resilience.md).

### What the Angular app does

- It sends the CSRF header. Angular has this built in:
  `withXsrfConfiguration({ cookieName: '__Host-csrf', headerName: 'X-CSRF-Token' })`.
- It calls `user-info` at the start and after a login.
- It reacts to the code `AUTH_SESSION_INVALIDATED`, not to every `401`.
- It tells the other tabs about a login or logout with a `BroadcastChannel`.

The test page at `https://localhost/dev/` does the same in plain JavaScript, until the Angular app
exists.

## 8. Compared with the alternatives

| Option | What it is | Compared with Cognito |
|---|---|---|
| **Keycloak** | Open-source identity provider you run yourself | Far more features and full control. You run, update and back up a server and its database |
| **Auth0, Clerk, Okta** | Hosted identity services | Nicer tools and login pages, usually more expensive as users grow |
| **Firebase Authentication** | Google's hosted service | Very quick to start with, tied to Google instead of AWS |
| **Better Auth, Passport** | Node libraries inside your app | No outside service, but the password hashes are in your database and your responsibility |
| **Your own code** | Password hashing, codes, reset, lockout | Good for learning. In production, there are many ways to get it wrong |

We use Cognito because the project targets AWS, and because not storing passwords is a real gain.

### Running Keycloak for millions of users

This is the work that Cognito takes off our hands. You run several Keycloak
[instances](glossary.md#instance) behind a [load balancer](glossary.md#load-balancer), and they all
share **one** database:

```
                     +- Keycloak 1 -+
gateway -> load      |      |       | -> one PostgreSQL (+ a standby copy)
           balancer  +- Keycloak 2 -+
                      shared cache
```

**Why more than one instance?**

- **So that login survives a crash.** With one instance, nobody can log in during a crash or an
  update. This is a reason for two instances even with 1,000 users.
- **For load.** What counts is password logins per second, not the number of users. Keycloak's own
  guide says 1 CPU core per 15 password logins per second. Most of that goes into the slow password
  hash from [section 3](#storing-the-session-id-safely).

An example: 1 million users who each log in once a day are about 12 logins per second on average. If
the busiest moment is ten times that, 120 per second, you need about 8 cores: for example 4 instances
with 2 cores each, plus some spare for when one of them fails.

**What do they share?**

- **The database:** users, password hashes, roles, settings and login sessions. If each instance had
  its own, Ann could register on instance 1 and not exist on instance 2.
- **A cache called Infinispan,** built into Keycloak. Each instance keeps often-used data in memory.
  When instance 1 changes something, it tells the others to throw away their old copy.

It is the same idea as our gateway: any instance can answer any request, because the shared data
lives outside them. For the gateway that place is Redis.

**Is the database now the weak point?** Yes, it is a
[single point of failure](glossary.md#single-point-of-failure). The usual answer is a standby copy
that takes over when the first one dies (on AWS: RDS Multi-AZ). Splitting the data over several
databases is rarely needed: a million users is a small table for PostgreSQL.

## 9. Interview questions

**What is the difference between authentication and authorization?**
Authentication finds out who you are, for example with a password, and fails with `401`.
Authorization decides what you may do, for example edit only your own comment, and fails with `403`.

**Sessions or JWT: which would you choose?**
It depends on who is talking. Between a browser and one backend I prefer a session: an opaque id in an
`HttpOnly` cookie, which I can end at any moment. Between services I prefer a short-lived JWT, because
each service can check it with a public key and needs no shared store. In this project the browser has
a session, and the gateway forwards a JWT to the services.

**How do you log out a user who has a JWT?**
You can't take the token itself back. You keep access tokens short-lived and cancel the refresh token,
so access ends within minutes or an hour. If it must end at once, you need a lookup, such as a list of
blocked tokens, and then you have given up the main advantage of a JWT. Our gateway keeps the token in
the session, so deleting the session ends access through it immediately.

**Is a JWT encrypted?**
Usually not. It is encoded and signed. Anyone who has it can read it, but nobody can change it without
breaking the signature. So no secrets in it.

**Where do you store tokens in a single-page app?**
Best: not in the browser. A backend for frontend keeps them in a server-side session, and the browser
gets an `HttpOnly` cookie. In `localStorage`, one XSS bug is enough to steal them.

**What is CSRF, and how do you prevent it?**
Another site makes the user's browser send a write to ours, and the browser adds our cookie by itself.
I use `SameSite=Lax`, check the `Origin` header on every write, and require a CSRF token in a header,
which the other site can't read. And a `GET` never changes anything.

**Does an API that uses the `Authorization` header need CSRF protection?**
No, as long as the token is only in that header. CSRF works because the browser adds **cookies** to a
request by itself, even when another site caused that request. It never adds an
`Authorization: Bearer <token>` header by itself: our own JavaScript has to read the token and write
the header. A page on `evil.example` can't read our token, so its request arrives without one and gets
a `401`. The price is that the token must be somewhere JavaScript can read it, so an XSS bug can
steal it. We use a cookie, so we do need the CSRF protection.

**Does CORS protect against CSRF?**
No. CORS controls who may read a response. A form on another site can still send a request, and for
CSRF sending is enough.

**`HttpOnly` protects against XSS, right?**
Only partly. A script can't copy the cookie, but it can send requests from the user's page while the
page is open. The real defence is to prevent the XSS: escape or sanitize, and use a Content Security
Policy.

**What is session fixation?**
The attacker makes the victim use a session id the attacker already knows, and waits for the login.
The cure is a new session id at every login.

**Why both an idle and an absolute timeout?**
The idle one ends forgotten sessions. The absolute one ends sessions that someone keeps alive, for
example an attacker with a stolen id.

**How do you protect tokens that you store on the server?**
I encrypt them with an authenticated encryption such as AES-256-GCM, with a new random IV for each
value. The key is not in the same place as the data, so a stolen backup of Redis alone is useless. The
session id is only hashed, because I never need it back. This doesn't help if someone takes over the
gateway itself, because the key is there.

**How do you avoid telling an attacker which emails are registered?**
The same answer for "unknown email" and "wrong password", and neutral answers for register and forgot
password. Response times should be similar too, and rate limits make testing a long list slow.

**How does two-factor authentication with an authenticator app work?**
During the setup, the server creates a secret for the user, and the user scans it into an app such as
Google Authenticator. At every login, the app calculates a 6-digit code from that secret and the
current time, and the server does the same calculation. If the codes match, the user has the phone. The
app needs no internet for that. The important rule: the password alone must not create a session, only
the password and the code together.

**Which second factor would you choose?**
Passkeys first, and an authenticator app as the alternative. A typed code can be stolen by a fake page
that passes it on at once. A passkey can't, because the browser uses it only on the domain it was made
for. SMS is weaker, because a phone number can be moved to another SIM card, but it is still much
better than only a password. I would also plan what happens when a user loses the phone.

**What is the difference between an ID token and an access token?**
The ID token tells the app who logged in. The access token is for calling an API. An API should accept
only access tokens.

**How does a service check a JWT from Cognito?**
It downloads the pool's public keys (JWKS), caches them, and checks the signature with the key named in
the token's header. Then it checks the issuer, the expiry, the app client and that it is an access
token.

**How would you run Keycloak for a million users?**
At least two instances behind a load balancer, so that login survives a crash or an update. They share
one PostgreSQL with a standby copy. I would size them by password logins per second at the busiest
moment, not by the number of users, because hashing passwords is what uses the CPU.

**What happens when five requests arrive with an expired access token?**
Without care, five refreshes start at once. With refresh token rotation, four of them could even fail,
because the first one replaced the token. So the first request starts the refresh, and the others wait
for the same result.
