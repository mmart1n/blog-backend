# 0026: Registration

Status: accepted

## Context
A visitor registers with an email address and a password, gets a 6-digit code by email, and confirms the address with it. The gateway does this with three calls to Cognito. ADR 0006 already says that registering must give the same answer whether or not the account exists, and ADR 0018 limits the requests. Still open were:
- What each endpoint answers, and which of Cognito's errors the visitor may see. Some of them give away who is registered.
- Who checks the password rules, the gateway or Cognito.
- What happens when Cognito is slow or down. These are the first calls that use `libs/resilience` (ADR 0022).

## Decision
**The endpoints**, all under `/api/v1/auth`. A successful answer has no body:

| Endpoint | Body | Answer |
|---|---|---|
| `POST /register` | `email`, `password`, `givenName`, `familyName` | 202 |
| `POST /confirm` | `email`, `confirmationCode` | 204 |
| `POST /resend-code` | `email` | 202 |

**What the visitor sees:**
- **A taken email gets the same 202 as a new one.** Nothing changes in the existing account, and no email is sent.
- **Every refused code is the same `400 AUTH_CODE_INVALID`:** a wrong or old code, an unknown email, an account that is already confirmed, or too many wrong codes.
- **A resend is always 202,** also if nobody is waiting for a code.
- **If the code email can't be sent, the answer is still 202,** also when Cognito has reached its limit of emails (`LimitExceededException`). The account exists by then, so the visitor can ask for a new code later. An error would show that the email is new, because a taken one gets the 202. For now, we see the problem only as a `warn` in the log. Reporting it to Sentry, once and not for every sign-up, comes with the outage reports later in M5.
- **If Cognito is down, the answer is `503 AUTH_UNAVAILABLE`.**
- **An error we don't expect is a 500,** so it reaches Sentry. This includes a wrong client secret in our own config: Cognito then sends the same error name as for a confirmed account, and only the message tells them apart.

**The password rules are in our schema too, and are checked before Cognito is called.** Floci looks at the email first and at the password second. So with a weak password, a taken email would answer "user already exists" and a new one "weak password". With our check, both get the same 400. Our rules must never be looser than those of the user pool.

**The calls to Cognito:**
- **No call is repeated,** neither by us nor by the AWS SDK, which sends a failed call up to 3 times by default (`maxAttempts: 1` turns that off). If a code was accepted but the answer got lost, a second try would hear "already confirmed", and the user would read "wrong code".
- **The time limit is 5 seconds,** not the usual 1, because Cognito also hands over an email during the call. This is an estimate.
- **The circuit breaker counts only outages:** no answer, no answer in time, a 5xx, or `TooManyRequestsException`. If wrong codes counted, ten users with a typo could stop everyone from registering.
- **The AWS SDK does not go through `createSafeFetch` (ADR 0023).** That one protects against addresses that a user can influence. The SDK's address comes only from our config.
- **`cognito.ts` is the only file that knows Cognito's errors.** The rest of the gateway sees our own errors.

## Consequences
**For the frontend:**
- After registering, show a text that is true in every case: "Check your email. If this address can be registered, we've sent a 6-digit code to it." Next to it, links to send a new code, log in and reset the password. Someone who forgot that they have an account gets no email, so these links are their way on.
- "Repeat password" is checked only in the frontend. The API refuses the field, like every unknown field.

**Weaknesses we accept:**
- **A taken email is answered a little faster,** because no email is sent. Someone who measures carefully could learn who is registered. The limit of 5 requests per IP address in 15 minutes makes this slow. Waiting for a fixed time would hide it, but it would make every registration slower.
- **Bob can register Ann's email with a password of his own.** He can't confirm it, because the code goes to Ann. But if Ann confirms that account, it has Bob's password, and he can log in. Once Ann resets the password, his password stops working. **The password reset must therefore also end all sessions of the user,** or Bob would stay logged in.

**To check on real AWS (M16):**
- how long the calls take, for the 5 seconds
- which error `resend-code` gets for a confirmed account: Floci sends `NotAuthorizedException`, AWS may send `InvalidParameterException`. Both are handled
- the client secret: Floci ignores a wrong secret hash when registering and confirming, so only a unit test with a fixed value checks how we make it
- a reached email limit: whether it gives `LimitExceededException` and the account is created, as the AWS docs for `SignUp` say

## Alternatives considered
- **Put the registration in a queue and answer at once:** it would survive a short Cognito outage, and hide the time difference. But the password would have to wait in the queue, and the user would not learn that something failed. An outage is rare, and "try again later" is an honest answer.
- **Say "this email is already registered":** friendlier, and many sites do it. But then anyone can check a list of emails against our users.
- **Send a new code when an unconfirmed email registers again:** helpful, but `register` allows 5 requests in 15 minutes and `resend-code` 3 per hour, so it would be a way around the stricter limit.
- **Let only Cognito check the password:** no rules to keep the same in two places, but it gives away who is registered, as described above.
- **Let the browser talk to Cognito directly,** with a library in the frontend: less code for us, but the tokens would reach the browser, and our rate limits would not apply.
- **A service file between the controller and `cognito.ts`:** today it would only pass the calls on. It makes sense once registering does more than one thing, for example creating a profile in M6.
