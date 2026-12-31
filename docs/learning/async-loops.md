# Async loops: `forEach`, `for...of` and `Promise.all`

Interview preparation: how to run an async function for every item of a list, and why `forEach` is
the wrong tool for it.

> The times and results were checked by running the examples on Node 24 (December 2026).

## The short answer

`forEach` never waits, not even with an `async` callback. Use `for...of` to go one after the other,
or `await Promise.all(list.map(...))` to run all at once.

## Why `forEach` can't wait

An `async` function always returns a **promise**: an object that stands for a result that comes
later. Whoever calls the function must wait for that promise. With `forEach`, the caller is not your
code but `forEach` itself, and it throws the promise away. Inside, it works roughly like this:

```ts
function forEach(callback) {
  for (const item of this) {
    callback(item); // no `await` here, so the promise is lost
  }
}
```

So this code is wrong:

```ts
ids.forEach(async (id) => {
  await deleteSession(id);
});
console.log('all deleted'); // runs before anything is deleted
```

The `await` in the callback does work, but it only pauses that one callback. Three things go wrong:

- **Too early:** the code after the `forEach` runs before the work is done.
- **The error is lost:** if one delete fails, nobody catches it. A `try/catch` around the `forEach`
  doesn't help, because the `forEach` is long finished when the error comes.
- **The service stops:** an error that nobody catches is an `unhandledRejection`, and that ends the
  process ([Node runtime](../node-runtime.md)).

## One after the other: `for...of`

```ts
for (const id of ids) {
  await deleteSession(id); // the next one starts when this one is done
}
console.log('all deleted'); // true
```

There is no callback here. The `await` belongs to your own function, so your function really pauses
at each step.

## All at once: `Promise.all`

```ts
await Promise.all(ids.map((id) => deleteSession(id)));
console.log('all deleted'); // true
```

`map` keeps what each call returns, so you get a list of promises. `Promise.all` waits for all of
them.

If one fails, `Promise.all` throws that error at once, but it can't stop the others: they keep
running. To wait for every call and see which ones failed, use `Promise.allSettled`. It never throws
because of a failed call. It gives you a list with a `status` for each one, `fulfilled` or
`rejected`, and you must check that list yourself, or the errors go unnoticed.

## Compared

Ten calls of 100 ms each:

| | Waits? | Order | Takes | When one call fails |
|---|---|---|---|---|
| `forEach(async ...)` | No | All at once | 0 ms, your code goes on immediately | Nobody catches it, the service stops |
| `for...of` with `await` | Yes | One after the other | About 1 s | `try/catch` works, the rest is not started |
| `await Promise.all(...)` | Yes | All at once | About 100 ms | `try/catch` works, the others keep running |
| `await Promise.allSettled(...)` | Yes | All at once | About 100 ms | Doesn't throw, you check the list |

## Which one to use

- **`for...of`** when the order matters, when a failure must stop the rest, or when many calls at
  once would be too much for the other side.
- **`Promise.all`** when the calls don't depend on each other and the list is short. With 10,000
  items it starts 10,000 calls at once, which can overload the database or the other service.
- **`Promise.allSettled`** when one failure must not hide the results of the others.
- **For a long list,** work in groups, for example 50 items at a time with `Promise.all`, one group
  after the other.

## Which array functions work with an async callback

No array method waits for a callback. The question is what it does with the promise it gets back.

**These work,** because they give the promises back to you. You still need the `await`:

| Function | What you get | How to use it |
|---|---|---|
| `map` | A list of promises | `await Promise.all(ids.map((id) => load(id)))` |
| `Array.from(ids, callback)` | The same as `map`, also for a `Set` or a `Map` | `await Promise.all(Array.from(ids, (id) => load(id)))` |
| `Array.fromAsync(ids, callback)` | One promise for the whole list. It goes one after the other | `await Array.fromAsync(ids, (id) => load(id))` |
| `reduce` | One promise, but every step must `await` the result of the step before | Use `for...of`, it does the same and is easier to read |

**These don't work,** because they use the promise as if it were the real answer, or ignore it:

| Function | What goes wrong |
|---|---|
| `forEach` | Ignores the promises and returns `undefined`, so `await Promise.all(ids.forEach(...))` fails with a `TypeError` |
| `filter` | Keeps every item, because a promise always counts as true |
| `some`, `every` | Always `true` (for a list that isn't empty) |
| `find`, `findIndex` | Always the first item |
| `findLast`, `findLastIndex` | Always the last item |
| `sort` | Doesn't sort: it needs a number, and a promise is not one |

ESLint or TypeScript reports the mistakes in this second table.

To filter with an async check, get all the answers first, then filter without `async`:

```ts
const allowed = await Promise.all(ids.map((id) => isAllowed(id))); // [true, false, true]
const result = ids.filter((_, index) => allowed[index]);
```

## Objects

`Object.entries(obj)` turns an object into a normal array of `[key, value]` pairs. It is not a loop
and has no callback, so everything above applies to its result. `Object.keys` and `Object.values`
work the same way, with only the keys or only the values.

```ts
const limits = { login: 5, register: 3 };
// Object.entries(limits) is [['login', 5], ['register', 3]]

// One after the other:
for (const [name, max] of Object.entries(limits)) {
  await saveLimit(name, max);
}

// All at once:
await Promise.all(
  Object.entries(limits).map(([name, max]) => saveLimit(name, max)),
);
```

`for...in` is a real loop, so an `await` pauses it too. Still, use `for...of` with `Object.entries`:

- **`for...in` gives the keys, not the values.** On an array these are the positions, as text:
  `for (const x in [10, 20])` gives `'0'` and `'1'`, not `10` and `20`.
- **It also visits inherited keys,** the ones that come from the object's prototype.
  `Object.entries` gives only the object's own keys.
- **TypeScript refuses `limits[name]`** in strict mode. In a `for...in`, `name` can be any text, not
  only `'login'` or `'register'`.

The rule for all of them: a real loop (`for`, `for...of`, `for...in`, `while`) can wait. A callback
can't make its caller wait.

## The same trap in other places

- **`setInterval` and `process.on`** ignore the promise too. Catch the errors inside the function
  you give them.
- **Express 5 route handlers may be async:** Express waits for the promise and gives an error to our
  error handler. Express 4 did not.

## How this project catches it

Two ESLint rules, in the root `eslint.config.mjs`:

- `no-floating-promises` reports a call to an async function without `await`.
- `no-misused-promises` reports an async function given to something that ignores its promise, such as
  `forEach`, and a promise used as a condition.

### What they don't catch

Neither rule reports a promise that is stored in a variable and never awaited:

```ts
save(); // thrown away on the spot: reported
const result = save(); // stored: not reported
```

Storing a promise is often correct. Here both calls start at once, and the `await` comes later:

```ts
const user = loadUser(); // starts now
const posts = loadPosts(); // starts now too, without waiting for the user
const [u, p] = await Promise.all([user, posts]);
```

To tell the two apart, a rule would have to follow the variable through the rest of the function.
Neither rule does that. Most of these mistakes are caught in another way:

| What happens to `result` | Who catches it |
|---|---|
| Never used | TypeScript (`noUnusedLocals`) |
| Used as the real value: `const ok: boolean = result` | TypeScript: a `Promise<boolean>` is not a `boolean` |
| Used as a condition: `if (result)` | `no-misused-promises` |
| Given to something that accepts any value: `console.log(result)` | Nobody |
| Awaited in only one branch of an `if` | Nobody |

Watch for the last two in reviews.

## Interview questions

**Why doesn't `await` work in `forEach`?**
It does, but it pauses only the callback. `forEach` ignores the promise the callback returns, so the
code after it doesn't wait, and errors are caught by nobody.

**`for...of` or `Promise.all`?**
`for...of` is one after the other: slower, but in order and gentle on the other side. `Promise.all`
is all at once: as fast as the slowest call, but only for short lists of independent calls.

**One call in `Promise.all` fails. What happens to the others?**
They keep running, but their results are lost. `Promise.allSettled` gives you every result.
