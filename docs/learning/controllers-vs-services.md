# Controllers and services: which work goes where

Interview preparation: how to decide whether a piece of code belongs in a
[controller](glossary.md#controller) or in a [service](glossary.md#service). The examples are the login and the logout of the gateway.

## The short answer

Ask one question: **would this work still be needed if the request did not come over HTTP?**

- **No:** it belongs in the **controller**. It reads the request or builds the answer: body, cookies,
  headers, status code.
- **Yes:** it belongs in the **service**. It is what the application really does: the steps, their
  order, and the rules.

A quick check while you write: code that needs `req` or `res` is controller work. A service never
gets either of them.

## A picture: the waiter and the cook

In a restaurant, the **waiter** is the controller. They take the order, check that it makes sense
("we have no table 50"), carry it to the kitchen, and bring the plate back.

The **cook** is the service. They know the recipe and the order of its steps. They don't know which
table the plate is for, or whether the order came from a table or by phone.

If the restaurant starts taking orders by phone, it needs someone new to take them, but the recipe
stays the same.

## All the layers

A request goes through them from top to bottom, and the answer comes back up:

| Layer | Its question | Example in the gateway |
|---|---|---|
| Routes | Which address leads to which function, and what runs before it? | `auth.routes.ts`: `POST /login`, first the rate limits, then the controller |
| [Middleware](glossary.md#middleware) | What must happen for many routes? | `enforce-session.ts`: checks the session |
| Controller | What did the browser send, and what does it get back? | `auth.controller.ts` |
| Service | What are the steps, and in which order? | `auth.service.ts` |
| Repository or client | How do I talk to this one database or system? | `session-store.ts` (Redis), `cognito.ts` (Cognito) |

A [repository](glossary.md#repository) is the only code that knows how the data is stored. The gateway has no SQL
database, so its `session-store.ts` is the closest thing to one. The first real repository, with
Prisma, comes with the `users` service (M6).

Each layer only calls the ones below it. A service never calls a controller or a middleware, and a
repository never calls a service.

Middleware and controllers are on the same level: both have `req` and `res`, and both may call a
service.

If you know Angular: a controller is like a component that reads the form and shows the result, and
the service is like an injectable service with the logic. The reason is the same, too: a second
component can use the service, but not the code inside the first component.

## Example 1: login

The controller, without its comments:

```ts
async (req, res) => {
  const { body } = parseRequest(req, { body: loginSchema });
  const { userInfo, sessionId, csrfToken } = await authService.login(body);

  setSessionCookies(res, { sessionId, csrfToken }, body.rememberMe);
  res.status(200).json(userInfo);
};
```

The service:

```ts
async function login(input: LoginInput) {
  const cognitoUser = await cognito.login(input);
  const { sessionId, csrfToken } = await sessionStore.create({
    ...cognitoUser,
    rememberMe: input.rememberMe,
  });
  logger.info({ userId: cognitoUser.userId }, 'User logged in');

  return { userInfo: toUserInfo(cognitoUser), sessionId, csrfToken };
}
```

Who does what, and why:

| Work | Where | Why |
|---|---|---|
| Check the body with the zod schema | Controller | The body is a part of the request |
| Check the password, then create the session | Service | These are the steps of a login, and their order matters |
| Write "User logged in" to the log | Service | It is true for every login, wherever it comes from |
| Choose which user fields may leave the gateway | Service | It is a rule: Cognito's tokens must never get out |
| Set the cookies | Controller | Cookies exist only in HTTP |
| Status 200 and the JSON body | Controller | The same |

The service **returns** the session id and the CSRF value. It doesn't know that they become cookies.

## Example 2: logout, used from two places

`authService.logout(sessionId)` deletes the session in Redis and then cancels the refresh token in
Cognito. Two different parts of the gateway call it:

1. **The logout controller**, when Ann clicks "Log out". It answers `204`.
2. **The middleware `enforceSession`**, when a request arrives with broken cookies, for example after
   a logout without a network. It ends the session and answers `401`.

The steps are the same, but the answers are different. That is why the steps are in the service and
the answers are not. If the service sent the `204` itself, the middleware could not use it. The steps
would be copied, and one day someone would fix only one of the two copies.

## Example 3: no service at all

Not every controller needs a service:

- **`register`, `confirm` and `resendCode`** make one call to Cognito each. A service between them
  would only pass the call on, so the controller calls `cognito` directly.
- **`heartbeat`** only sends the cookies again. That is pure HTTP work.

Add the service when there is something to put in it: a second step, a rule, or a second caller.

Some teams always add one, so that every route looks the same. Both ways are fine. The price of
always adding one is a lot of functions that do nothing; the price of our way is that you must move
the code when a second step arrives.

## One instance or plain functions?

It depends on whether the service needs something from outside.

**It needs dependencies**, such as Redis, Cognito or a logger. Then a function builds the service
from them. This is called a [factory](glossary.md#factory):

```ts
const authService = createAuthService({ cognito, sessionStore, logger });
```

`app.ts` calls it once, at startup, and passes the same object to the routes and to `enforceSession`.
So there is one instance in the running gateway, like with `providedIn: 'root'` in Angular. The
difference is that we pass it on by hand, and Angular does that for you.

**It needs nothing.** Then a plain exported function is enough, like `toUserInfo(session)`.

What we avoid is building the service in its own file:

```ts
export const authService = createAuthService({ cognito, sessionStore, logger }); // don't
```

This runs as soon as any file imports it, so Cognito and Redis would have to exist by then. A test
could not simply pass in stand-ins for them.

## Cases that are easy to get wrong

**Checking the input.** There are two kinds of checks:

- Is the request well formed? "The email is missing", "the title is longer than 200 characters".
  This is the controller's work, with zod.
- Is this allowed right now? "Comments are switched off", "this slug is already taken". This is the
  service's work, because it needs data or a rule.

**Who may do it.** "Is anyone logged in?" and "is it an admin?" are checked before the controller, by
`requireSession` and `requireRole`. "Is this Ann's own comment?" belongs in the service, because the
comment must be loaded first.

**Errors.** A service doesn't write an answer. It throws an error with a `code`, and the error
middleware turns it into the response. But where does the HTTP status come from? There are two ways:

- **Our way: the status is in the error**, next to the code. This is simple, and nothing can be
  forgotten. The price is that our services know a little about HTTP.

  ```ts
  throw new NotFoundError(ErrorCode.POST_NOT_FOUND); // the class sets the status 404
  ```

- **The strict way, which we don't use: the error has only the code.** The services know nothing
  about HTTP, but the error middleware needs a list with the status for every code. If someone adds
  an error and forgets its line, the answer gets a wrong status.

  ```ts
  // In the service:
  throw new PostNotFoundError(); // no status, only the code POST_NOT_FOUND

  // In the error middleware:
  const statusByCode = { POST_NOT_FOUND: 404, SLUG_TAKEN: 409 };
  ```

Our way also works for a caller without HTTP, such as a scheduled job. It catches the error, looks at
`error.code` and ignores the status.

**Cookies.** Reading and setting them is always controller or middleware work. A service gets the
plain value, such as `sessionId`.

**Values from the request.** Give the service only what it needs: `logout(sessionId)`, never
`logout(req)`.

## What goes wrong when they are mixed

**The service gets `req` or `res`.** Say the rule "only the author may edit a comment" sits in a
function that takes `req`. Then a scheduled job, a message from a queue or a gRPC call can't use it,
because none of them has an Express request. This will matter here: `users` and `blog` will be called
over gRPC, not over HTTP.

**The controller contains the steps.** This is called a **fat controller**. The steps can't be used
from a second place, and every test of a rule needs a complete HTTP request.

**Two places send the answer.** If the service sends one and the controller sends another, Express
throws `ERR_HTTP_HEADERS_SENT` ("Cannot set headers after they are sent to the client").

## How this helps the tests

- **Service tests** (`auth.service.spec.ts`) call `login(...)` like any other function, with
  stand-ins for Cognito and Redis. They check the steps: is the session deleted before the token is
  cancelled? What happens if Redis is down?
- **Route tests** (`auth.routes.spec.ts`) send real HTTP requests to the app. They check the status,
  the body and the cookies.

If a test of a rule needs a fake `res`, the rule is probably in the wrong layer.

## Checklist for new code

1. Does it read the request or build the answer? **Controller.**
2. Must it happen for many routes? **Middleware.**
3. Is it a step, an order of steps or a rule? **Service.**
4. Is it about how one database or system is called? **Repository or client.**
5. Is the service only passing one call on? **Leave the service out for now.**

## Interview questions

**What is the difference between a controller and a service?**
The controller translates between HTTP and the application: it checks the request, calls the service,
and builds the answer. The service contains the [business logic](glossary.md#business-logic), which
means the steps and rules, and knows nothing about HTTP.

**Why not put everything in the controller?**
The logic could be used only through that one route, and testing it would always need an HTTP request.
In a service, a job, a queue consumer or another route can use it too.

**What is the difference between a service and a repository?**
The service decides what must happen. The repository knows how the data is read and written. So a
change in the database stays in the repository.

**Where do you validate?**
The form of the request at the edge, in the controller. Rules that need data or the current state, in
the service.

**How does a service report an error, if it can't send a status?**
It throws a typed error. One error middleware turns it into the response, so the format is the same
everywhere.

**Does every controller need a service?**
No. If there is only one call to make, a service that passes it on adds nothing. It is worth adding
with the second step, the first rule or the second caller.
