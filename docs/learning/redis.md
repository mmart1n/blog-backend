# Redis

Interview preparation: the technology itself, then how this project uses it. Facts checked against
Redis 8.12 (the version in `compose.yaml`), the node-redis 6.4 docs and the AWS ElastiCache docs.
Linked words are explained in the [glossary](glossary.md).

## 1. What it is, and the problem it solves

Redis is a server that keeps data **in memory** and answers over the network, usually in well
under a millisecond. You store values under keys (`SET user:42:name Ann`) and read them back
(`GET user:42:name`).

The problem it solves: a service usually runs as several [instances](glossary.md#instance) (copies of
the same program) behind a [load balancer](glossary.md#load-balancer). Anything kept in one instance's
memory (a `Map`, a counter) is invisible to the others and lost when it restarts. A database could
share it, but it is too slow for something checked on every request, such as a session or a rate
limit. Redis is the **shared, very fast memory** for all instances.

Who talks to Redis: our services, never the browser. In this file, the
[client](glossary.md#client) always means the **Redis client**: the `node-redis` object inside one of
our services (the gateway, the worker), which holds the connection and sends the commands.

## 2. Core concepts

### Keys, types and expiry

| Concept    | What it means                                                                                                    |
| ---------- | ---------------------------------------------------------------------------------------------------------------- |
| Key        | A string name. `user:42:session` style with colons is only a naming habit, not folders                          |
| Data types | **String** (also numbers: `INCR` adds 1), **hash** (an object of fields), **list**, **set** (unique members), **sorted set** (members kept in order by a score), **stream** (a stored log of messages). Redis 8 also ships JSON, search, time series and vector types. What each is built on: [Under the hood](#under-the-hood-data-structures) |
| Expiry     | `EXPIRE key 60` or `SET key value EX 60` deletes the key after 60 seconds. This is its [TTL](glossary.md#ttl) (time to live). `TTL key` shows the seconds left: `-1` means no expiry, `-2` means the key is gone |

### One command at a time

Think of Redis as a shop with **one cashier**. Customers (commands from all clients) queue, and the
cashier serves them strictly one after another. Newer Redis versions add helpers who unpack and pack
the bags: they read the bytes of incoming commands from the network and write the replies back
(network [I/O](glossary.md#io)). But only the one cashier runs commands. The browser works the
same way: one main [thread](glossary.md#thread) runs your Angular code, however many network
requests are in flight.

Two consequences, one good and one bad:

- **Each command is [atomic](glossary.md#atomic).** Nothing can run in the middle of a command. Two
  gateway instances calling `INCR visits` at the same moment always end with +2, never +1. That's
  why rate limit counters work in Redis without any locking.
- **One slow command makes everyone wait.** `KEYS *` on a million keys means the cashier is busy
  with one customer for a whole second, and every other client waits, like a long synchronous loop
  freezing an Angular page. The fix is `SCAN`: it returns keys in small batches with a
  [cursor](glossary.md#cursor) (a bookmark), and you call it again to continue. Other clients'
  commands run between the batches.

### Several commands at once

Four tools, for two different questions: "how do I send several commands **quickly**?"
(pipelining) and "how do I make sure **nobody else's command runs between mine**?" (`MULTI`/`EXEC`,
`WATCH`, Lua).

#### Pipelining

Normally a client sends a command, waits for the answer, then sends the next one. Each wait is a
network [round trip](glossary.md#round-trip). [Pipelining](glossary.md#pipelining) sends all
three at once and then reads the three answers: about 1 ms instead of 3. node-redis does it by
itself for commands sent in the same moment.

Redis still runs them **in the order sent, one after another**. But other clients are also in the
cashier's queue, so their commands **can** run between yours:

```
gateway A sends (pipelined):   GET a    GET b    GET c
Redis runs:                    GET a  [gateway B: SET b 5]  GET b  GET c
```

Pipelining is only about speed. If nothing may run in between, use one of the next three.

#### MULTI and EXEC

`MULTI` means "start collecting". Redis doesn't run the commands that follow; it only queues them
and answers `QUEUED`. `EXEC` means "now run everything you collected, in one go". `DISCARD`
throws the collected commands away instead.

Example: moving 10 points from user `a` to user `b`:

```
MULTI                     -> OK        (start collecting)
DECRBY a:points 10        -> QUEUED    (not run yet)
INCRBY b:points 10        -> QUEUED    (not run yet)
EXEC                      -> [90, 110] (both run now, back to back)
```

When `EXEC` arrives, the cashier runs both commands before serving anyone else. So no other client
can ever read the in-between state, where `a` has lost the points but `b` doesn't have them yet.

Two limits:

- **No rollback.** Unlike a SQL transaction, if one command fails while running (for example
  `INCRBY` on a key that holds text), the other commands still happen.
- **No decisions in the middle.** While collecting, nothing runs, so you can't read a value and
  choose the next command based on it. The answers only come back at `EXEC`. For "read, then
  decide, then write", use `WATCH` or a Lua script.

#### WATCH

A shop has `stock = 1`. Two buyers, A and B, each want to read the stock, check it's above 0,
then decrease it. Without protection both read `1`, both decide "yes", both decrease, and stock
becomes `-1`: the item is sold twice.

`WATCH stock` tells Redis "remember this key; if anyone changes it before my `EXEC`, cancel my
`EXEC`":

```
A: WATCH stock
A: GET stock              -> 1       (A's Node code decides: can buy)
B: DECR stock             -> 0       (B buys first)
A: MULTI
A: DECR stock             -> QUEUED
A: EXEC                   -> (nil)   cancelled: stock changed after WATCH. Nothing ran
A: starts again: WATCH, GET stock -> 0, "sold out"
```

This is [optimistic locking](glossary.md#optimistic-locking): don't block anyone in advance; check
at the end, and retry if someone got there first. HTTP has the same idea for forms:
[ETag and If-Match](glossary.md#etag-and-if-match).

#### Lua scripts

[Lua](glossary.md#lua) is a small programming language. You can send Redis a short Lua script, and
the cashier runs the **whole script** before serving the next customer. So inside a script you can
read, decide and write, and nobody can change anything in between.

The same shop, with a script instead of `WATCH`. Buyer A doesn't read the stock in Node at all. A
sends the whole decision to Redis:

```lua
-- "If there is stock, take one and say yes; otherwise say no."
local stock = tonumber(redis.call('GET', KEYS[1]))   -- KEYS[1] is 'stock'
if stock > 0 then
  redis.call('DECR', KEYS[1])
  return 1   -- bought
end
return 0     -- sold out
```

```
A: EVAL <script> stock    -> Redis runs: GET 1, 1 > 0, DECR -> 0, returns 1    (A bought it)
B: EVAL <script> stock    -> Redis runs: GET 0, 0 > 0 is false, returns 0       (B: sold out)
```

B's script can't start until A's has finished, so the "both read 1" problem can't happen, and
**nobody has to retry**.

#### WATCH or Lua?

Both solve "read, decide, write". The difference is **where the decision runs**:

|                         | `WATCH`                                                         | Lua script                                                   |
| ----------------------- | --------------------------------------------------------------- | ------------------------------------------------------------ |
| Where the decision runs | In your Node code, between commands                             | Inside Redis                                                 |
| If someone interferes   | Your `EXEC` is cancelled; you retry (in a loop)                  | Nobody can interfere; no retry                               |
| What the decision can use | Anything: a database query, another service, complex TypeScript | Only data in Redis, and simple logic                       |
| Cost                    | More round trips, and retries under heavy competition           | One round trip, but Redis is blocked while it runs, so keep it short |

**Rule of thumb:** use a Lua script when the decision only needs data that's in Redis (stock,
counters, locks). Use `WATCH` when the decision needs something outside Redis, which a script can't
reach.

**Do you need to learn Lua?** No. Node interviews ask what scripts are **for** ("how do you make
read-decide-write atomic in Redis?"), not Lua syntax. Recognise `redis.call('GET', ...)`, know that
`KEYS` and `ARGV` are the inputs, and copy the few standard scripts (release a lock, extend a lock,
rate limit). Libraries ship most of the scripts you need.

### Messages: pub/sub and streams

**[Pub/sub](glossary.md#pubsub).** `PUBLISH comments "new comment"` reaches every client that has
run `SUBSCRIBE comments` and is **connected right now**. Nothing is stored: a client that is
disconnected at that moment never gets it.

**Streams** are a stored log of messages, a small Kafka inside Redis. We don't use them (SQS does
this job for us, [section 3](#3-compared-with-the-alternatives)), but they show up in interviews.

The parts below build on each other, so read them in order: what lives where, who shares a group, how
an instance gets messages, what happens when one crashes, the whole story step by step, scaling,
acks, trimming, and finally how Kafka differs.

#### What lives where

**The key idea: messages don't belong to a group, and the group is not our services.** Everything
here is data **inside Redis**; our services are only programs that ask Redis for messages:

A snapshot at 10:01. Three messages have been added so far, and each group is at a different point:

```
INSIDE REDIS (data)                                      OUR SERVICES (programs)

stream "emails"
  msg 1 (Ann)    msg 2 (Bob)    msg 3 (Cid)

group "senders"                                          worker service:
  msg 1: given to worker-1, acked: done                    instance 1, asks as "worker-1"
  msg 2: given to worker-2 at 10:00, not acked yet         instance 2, asks as "worker-2"
  msg 3: not given to anyone yet
  -> bookmark: after msg 2 (msgs 1 and 2 are handed out)
  -> pending:  msg 2 (worker-2, since 10:00)
  -> the next member of "senders" that asks gets msg 3

group "indexers"                                         search service:
  msg 1: given to search-1, acked: done                    instance 1, asks as "search-1"
  msg 2: not given to anyone yet                           instance 2, asks as "search-2"
  msg 3: not given to anyone yet
  -> bookmark: after msg 1
  -> pending:  (empty)
  -> the next member of "indexers" that asks gets msg 2
```

The bookmark marks what a group has **already handed out**, not what comes next: worker 2 already
has msg 2 (that's why it's pending), and the next request from the `senders` group gets msg 3. The
same msg 2 is still waiting for the `indexers` group, because each group has its own bookmark.

- **The stream** (`emails`) is one list of messages in the order they were added, like a newspaper
  archive. Adding is `XADD`.
- **A [consumer group](glossary.md#consumer-group)** (`senders`) is a small record next to the
  stream, created once with `XGROUP CREATE`. It's a **reader** of the stream, and holds two things:
  - **a bookmark**: the last message the group has handed out (given to one of its members to work
    on);
  - **a pending list**: messages handed out but not yet confirmed as done, each noted with who has
    it and since when.
- Several groups can read the same stream, each with its own bookmark, like two teams going through
  the same archive independently.

Our instances keep nothing: they only know the group's name and their own name. The bookmark and the
pending list are kept **by Redis**, in its memory, like any other key. If Redis loses its data (a
restart without persistence, see [Memory and persistence](#memory-and-persistence)), the stream and
the groups are gone. Our instances keep running, but the group they ask for no longer exists.

#### Who shares a group

A **member** of a group (Redis calls it a consumer) is just a name that a program gives when it asks
for messages, such as `worker-1`. It's usually one per **instance** of a service: worker 1 and
worker 2 are the same Node service running twice, in two containers. Not threads: a Node process runs
your code on one thread, so one process is one member ([Worker](glossary.md#worker)).

A program joins a group simply by asking with the group's name; there is no sign-up step. So the
**group name decides who shares the work**:

- The 2 instances of the worker service both ask as group `senders`, so they **split** the messages:
  each email is sent once, by one of them.
- The search service must see **every** message too, so its 2 instances use **their own** group,
  `indexers`. Each message is then handled once by the worker service and once by the search
  service.
- If both services wrongly used the name `senders`, Redis would treat all 4 instances as one team.
  Each message would go to only one of the 4, so some emails would never be sent (a search instance
  got them) and some posts never indexed.

Rule: **one group per service**, and that service's instances share it.

#### How an instance gets its messages

**How does Redis know an instance is free to take more?** It doesn't, and it doesn't need to. Redis is passive: it
never sends anything on its own. The instance announces it's free by **asking**. Every worker
instance runs a loop:

```ts
while (running) {
  // "I'm free: give me up to 10 messages nobody in my group has had yet."
  // BLOCK 5000: if there are none, wait up to 5 s for new ones, then return empty.
  const batch = await redis.xReadGroup('senders', 'worker-1', { key: 'emails', id: '>' }, {
    COUNT: 10,
    BLOCK: 5000,
  });
  for (const message of messagesOf(batch)) {
    await sendEmail(message);
    await redis.xAck('emails', 'senders', message.id); // done
  }
}
```

The ack only says "done"; it doesn't bring the next message. The loop goes back to the top and
**asks again**. Two options make the asking cheap:

- `COUNT: 10` means **up to** 10 messages per request. If only 3 are waiting, the instance gets
  those 3 at once.
- `BLOCK: 5000` makes the request **wait at Redis** for up to 5 seconds. If no message is there,
  Redis keeps the request open and answers **the moment** a message arrives, even after 0.1 s. If 5
  s pass and no message has arrived, Redis answers with an empty list. The loop then sends the same
  request again right away ("up to 10, wait up to 5 s"). This is called **long polling**; SQS works
  the same way.

```
10:00:00.0  asks (COUNT 10, BLOCK 5000)  -> 10 waiting: gets 10 at once
10:00:02.0  all 10 sent and acked; asks  -> only 3 waiting: gets 3 at once
10:00:02.5  all 3 done; asks             -> nothing there: Redis keeps the request open...
10:00:03.1                                  ...a message arrives: Redis answers at once with 1
10:00:03.4  done; asks                   -> no message for 5 s: at 10:00:08.4 Redis answers "empty"
10:00:08.4  asks again immediately       -> Redis keeps the request open again...
```

A busy instance is inside `sendEmail` and isn't asking, so it gets nothing new. A fast instance comes
back to `xReadGroup` sooner and simply takes more. Redis never divides the messages in advance and
never needs to know how many instances there are; each request takes the next messages after the
bookmark. This is a **pull** model: the bakery with one pile of order slips, where each baker walks to
the pile when their hands are free.

**Why doesn't another instance pick up a message while the first one works on it?** Because of the
bookmark. Say worker 2 has just been given Bob's message: the group's bookmark moved past it, and `>` means "only messages
after the bookmark". So Bob's message is **not** removed from the stream, and **not** in any queue
for others. It's just written in the pending list as "given to worker-2 at 10:00", and nobody else
will be given it by `>`.

#### When an instance crashes

**If worker 2 crashes before its ack, does Redis put the message back after a while?** No, and that's the big difference
from SQS. SQS puts a message back by itself when the visibility timeout runs out. Redis does nothing:
Bob's message would sit in the pending list forever, unless **your code** claims it. So you add a
second job to every worker instance:

```ts
// Every 30 s: "give me messages that have been pending longer than 60 s, whoever had them".
setInterval(async () => {
  const claimed = await redis.xAutoClaim('emails', 'senders', 'worker-1', 60_000, '0-0');
  for (const message of claimed.messages) {
    await sendEmail(message);
    await redis.xAck('emails', 'senders', message.id);
  }
}, 30_000);
```

Worker 1 then takes over Bob's message, sends it, and acks it. (Libraries for Redis streams often
include this loop; with plain node-redis you write it yourself.)

#### The whole story, step by step

Everything above, in one run. Actors: **the gateway** (writes), **Redis**, and two instances of the
worker service, **worker 1** and **worker 2**, members of the group `senders`.

| Step | Who      | Command                                              | What happens                                                                                 |
| ---- | -------- | ---------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| 0    | Setup    | `XGROUP CREATE emails senders $`                     | Done once: creates the group `senders` with its bookmark at the current end of the stream    |
| 1    | Gateway  | `XADD emails * to ann@x.com`                         | Appends Ann's message. `*` lets Redis pick the id: the time in milliseconds plus a counter, `1734870000000-0` |
| 2    | Gateway  | `XADD emails * to bob@x.com`                         | Appends Bob's message: `1734870000001-0`. Both are in the same stream; neither belongs to a group |
| 3    | Worker 1 | `XREADGROUP GROUP senders worker-1 STREAMS emails >` | Worker 1 is free and asks. `>` means "the next message nobody in my group has received yet". Redis hands it Ann's, moves the group's bookmark past it, and notes in the pending list: "Ann's, given to worker-1" |
| 4    | Worker 2 | `XREADGROUP GROUP senders worker-2 STREAMS emails >` | The bookmark is already past Ann's, so worker 2 gets **Bob's**. That's how each message goes to only one member |
| 5    | Worker 1 | `XACK emails senders 1734870000000-0`                | Ann's email is sent: "done" ([ack](glossary.md#ack)). Removed from the group's pending list   |
| 6    | Worker 2 | crashes before `XACK`                                | Bob's stays in the pending list: "given to worker-2, not confirmed"                          |
| 7    | Worker 1 | `XAUTOCLAIM emails senders worker-1 60000 0`         | Worker 1's claim loop: "give me messages pending for more than 60 s". It takes over Bob's, sends it, and acks it |

What Redis does for you, and what your code does:

| Redis does automatically                                          | Your code does                                                                         |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Hands each new message to only one member of the group (steps 3-4) | Creates the group once (step 0)                                                        |
| Tracks the bookmark and the pending list                          | Calls `XREADGROUP` in a loop, does the work, calls `XACK` (steps 3-5)                  |
|                                                                   | **Retries a crashed member's messages** (step 7) with the claim loop. SQS does this part automatically with its visibility timeout, one reason we use SQS |

#### Adding and removing instances

**What happens when autoscaling adds or removes an instance?** Nothing has to be redistributed,
because nothing was distributed in the first place:

| Case | What happens |
| ---- | ------------ |
| **An instance is added** | It starts its loop and asks as group `senders` with its own name, `worker-3`. From its first request it gets messages. The others change nothing |
| **An instance is removed, gracefully** | On `SIGTERM` (our graceful shutdown) it stops asking, finishes and acks the messages it holds, and exits. Nothing is handed back, because there's nothing to hand back |
| **An instance is killed, or crashes** | Its unacked messages stay in the pending list under its name until another instance's claim loop takes them over, as above |

#### What an ack changes, and for whom

After worker 1 acks Ann's message (step 5):

| Who                                        | Sees                                                                                         |
| ------------------------------------------ | -------------------------------------------------------------------------------------------- |
| Group `senders`                            | Ann's is done: off its pending list, and no member will be given it again                     |
| The stream                                 | Unchanged: Ann's message is still there                                                       |
| Group `indexers` (instances of the search service) | Has its own bookmark, so it gets Ann's **and** Bob's messages, whether or not `senders` has acked them. Acks of one group never affect another |
| Anyone reading the history (`XRANGE emails - +`) | Every message still in the stream, acked or not                                         |

That's how one event can feed several services: one group per service, and inside each group the
instances share the work. Our M10 design does the same with AWS: one SNS topic copies each event
into several SQS queues, one per consuming service.

#### Trimming

Because acks don't delete anything, a stream grows forever unless you cut it. First, the parts of an
`XADD` with trimming:

| Part             | Meaning                                                                                        |
| ---------------- | ---------------------------------------------------------------------------------------------- |
| `emails`         | The stream                                                                                     |
| `MAXLEN ~ 10000` | After adding, keep about the last 10,000 messages                                              |
| `*`              | Let Redis choose the new message's id                                                          |
| `to ann@x.com`   | The **new message's content**: a field `to` with the value `ann@x.com`. A message is a set of field-value pairs, like a small object; more pairs can follow |

Two ways to trim:

- **By length:** `XADD emails MAXLEN ~ 10000 * to ann@x.com` adds a **new** message for Ann at the
  end. If the stream now holds 10,001 messages, the **oldest** one, at the start, is removed, and
  Ann's is the newest of the 10,000. The `~` means "about": Redis removes old messages in whole
  internal blocks, which is much faster, so it may briefly keep a few more than 10,000.
- **By age:** ids start with the time, so `MINID ~ <id of 7 days ago>` drops every message whose id
  is smaller, which means older than 7 days. You compute that id yourself: `${Date.now() - 7 days in
  ms}-0`.

**Nothing trims by itself.** Unlike a key's TTL or a cookie's expiry, stream messages have no
expiry. Trimming happens only when a command runs: as an option of every `XADD` ("add this, and
drop what's too old"), or as a separate `XTRIM` command, for example from a scheduled job every hour.
Until one of them runs, old messages stay.

Trimming deletes messages even if some group hasn't processed them yet, so choose limits well above
how far behind a group can fall.

#### Kafka does it differently: partitions and rebalancing

Interviewers like this contrast. Three Kafka words first:

| Kafka word    | Meaning                                                                                                |
| ------------- | ------------------------------------------------------------------------------------------------------ |
| **Topic**     | A named stream of messages, like our Redis stream `emails`. Services write to a topic and read from it |
| **Partition** | A topic is split into several separate, ordered sub-logs, and each message goes into one of them. This file calls them **lanes**: a topic `emails` with 3 partitions is 3 mini-streams side by side |
| **Consumer**  | A member of a consumer group: usually one Node instance (one process) running a Kafka client. Same idea as a member of a Redis group |

**Fixed lanes (partitions).** A Kafka topic is split, when you create it, into a fixed number of
**partitions**, say 3 lanes numbered 0, 1 and 2. Every message goes into exactly one lane, chosen
from its key: `hash(userId) % 3`. So all messages about user 42 always land in the same lane, in the
order they were sent. It's like a supermarket where your checkout lane is decided by the first
letter of your name: A to H in lane 0, and so on. Same name, same lane, every time.

**Assignment.** Kafka then **deals the lanes out** among the members of a group: with 3 lanes and
3 members, each member owns exactly one lane and reads only that lane. That's the opposite of Redis:
here the work **is** divided in advance, and that's what keeps each user's messages in order (one
reader per lane).

**So is the order guaranteed?** Only **within one lane**, not across the whole topic:

- All messages with the same key (user 42) land in the same lane and are read by one consumer, in
  the order they were sent. User 42's "account created" is always handled before their "email
  changed".
- Messages with **different** keys are in different lanes, read by different consumers at their own
  speed. User 7's later message can finish before user 42's earlier one.

That's usually exactly what's needed: the order per user, per post or per order matters, the order
between unrelated users doesn't. If you truly need one global order, you use a single lane, but then
only one consumer can read it, so there's no parallel work.

For comparison: a Redis stream is ordered, but once several instances process it in parallel, the
order in which messages **finish** isn't guaranteed. A standard SQS queue doesn't even promise
delivery order; an SQS FIFO queue with a "message group id" works like a Kafka key.

**Rebalance.** When a member joins or leaves, the lanes have to be dealt out again. How the members
know:

1. Every member regularly sends a **heartbeat** ("I'm alive") to one Kafka server that acts as the
   group's coordinator. A new member announces itself to it; a crashed member stops sending
   heartbeats, and after a timeout the coordinator counts it as gone.
2. The coordinator answers the next heartbeat of every member with "rebalance in progress". The Kafka
   client library inside each instance handles this; your code only gets a callback if it wants one.
3. Each member saves how far it got in its lanes (its **committed offset**, Kafka's bookmark, kept
   inside Kafka) and lets go of its lanes. Nothing is "given back": in Kafka messages are never
   removed when read, so there's nothing to return, only bookmarks.
4. The coordinator deals the lanes out again, and each member continues its new lanes from their
   saved bookmarks.

During steps 2 to 4 those members process nothing: a short pause. And anything a member processed
but hadn't saved its bookmark for is processed **again** by the new owner, which is why consumers
must be [idempotent](glossary.md#idempotent). Newer Kafka versions shorten the pause by moving only
the lanes that must move.

|                         | Redis streams, SQS                         | Kafka                                              |
| ----------------------- | ------------------------------------------ | -------------------------------------------------- |
| How work is shared      | Each member takes the next message (pull)  | Lanes are dealt out to members in advance          |
| Order                   | No order guarantee among members           | Strict order within each lane                      |
| Member joins or leaves  | Nothing happens                            | Rebalance: a short pause, lanes are dealt out again |
| A member crashes        | Its messages are claimed (Redis: by your code; SQS: automatically) | Its lanes go to others in the rebalance |

### Memory and persistence

Redis keeps everything in RAM, which is why it's fast and also why it's limited.

**Memory limit and [eviction](glossary.md#eviction).** `maxmemory` caps memory; the default `0`
means no limit. `maxmemory-policy` decides what happens when Redis is full:

| Policy         | When full                                                                                         |
| -------------- | ------------------------------------------------------------------------------------------------- |
| `noeviction`   | The default. New writes fail with an error; reads still work                                      |
| `allkeys-lru`  | Deletes the key whose **last read was longest ago** (least recently used)                         |
| `allkeys-lfu`  | Deletes the key that is **read least often** (least frequently used)                              |
| `volatile-lru` | Like `allkeys-lru`, but only among keys that have a TTL; keys without one are never deleted       |

The difference between [LRU and LFU](glossary.md#lru-and-lfu), with two cached keys at 12:00:

- `home-page` was read 10,000 times today, the last time at 11:58.
- `post-old-123` was read once, at 11:59.

LRU looks only at **when**, so it deletes `home-page` (last read longer ago). LFU looks at **how
often**, so it deletes `post-old-123` (rarely read). LFU keeps popular keys better; LRU adapts
faster when what's popular changes.

To find "the key read longest ago", Redis would have to compare all its keys, a million of them,
every time it needs room. Too slow. So it uses [sampling](glossary.md#sampling): it picks **5 keys
at random** (the `maxmemory-samples` setting) and deletes the oldest **of those five**. Like a shop
checking the dates on 5 random yogurts instead of all 10,000. It's not always the very oldest key in
Redis, but close enough, and far faster. A higher `maxmemory-samples` is more exact and uses more
CPU.

One deletion is not always enough. Eviction runs when a write would take Redis over `maxmemory`, and
the key it deleted may be smaller than what is being written:

```
maxmemory 100 MB, Redis is full. A client writes a 50 KB value.
round 1: sample 5 keys, delete the oldest (2 KB freed)    -> still 48 KB short
round 2: sample 5 more, delete the oldest (3 KB freed)    -> still 45 KB short
...      rounds continue until 50 KB are free
then:    the write is stored
```

That's what "repeat until there's room" means: sample, delete, check the memory again, and go on
until the new write fits under the limit.

**[Persistence](glossary.md#persistence)** is optional. RAM is wiped when the process stops, so
Redis can also write the data to disk. There are two ways, and you can use both:

- **[RDB](glossary.md#rdb) snapshots:** like taking a photo of the whole dataset and saving it to a
  file every so often. By default a photo is taken if at least 1 key changed in the last hour, 100
  in 5 minutes, or 10,000 in 1 minute. After a restart Redis loads the last photo, so anything that
  changed after it is lost.
- **[AOF](glossary.md#aof):** a diary. Every write command is appended to a file, and after a
  restart Redis replays the diary. It's off by default. With `appendfsync everysec` the diary is
  forced to disk once a second, so a crash loses at most about one second of writes.

### One Redis or several?

Locally we run **one** Redis, and for a small app that's often enough. But one server is a
[single point of failure](glossary.md#single-point-of-failure): if its machine dies, every session
is gone and nobody can stay logged in until it's back. So production setups often run several Redis
servers, for three different reasons.

#### Reason 1: surviving a dead server (primary and replicas)

You run two (or more) Redis servers holding the same data:

```
            writes and reads                    copies every change
gateway  ───────────────────▶  primary  ─────────────────────────────▶  replica
```

- The [primary](glossary.md#primary) is the one that accepts writes.
- The [replica](glossary.md#replica) receives a copy of every change from the primary. It can answer
  reads, but its main job is to be ready.
- When the primary dies, the replica is [promoted](glossary.md#promotion): it becomes the new
  primary, and the clients are pointed to it. This switch is a [failover](glossary.md#failover).
- Self-hosted, someone must notice the death and run the failover:
  [Sentinel](glossary.md#sentinel), a few small watcher processes. On ElastiCache, AWS does it.

#### Can something be lost in a failover, and how do you handle it?

**Loss 1: writes the replica never got.** Replication is
[asynchronous](glossary.md#async-replication): the primary answers "OK" to the gateway first, and
sends the change to the replica a moment later (usually under a millisecond). If the primary dies
inside that moment, the change dies with it:

```
12:00:00.000  gateway: SET session:abc ...     primary: "OK"   (saved in the primary only)
12:00:00.000  primary dies, before sending it to the replica
12:00:05      replica promoted: it has no session:abc
```

How to handle it:

- **Mainly by design: keep only data you can lose or rebuild in Redis.** A lost session means the
  user logs in again; a lost cache entry is rebuilt from the database; a lost rate limit count lets
  one extra request through. That's our approach. Data that must never be lost (posts, comments,
  accounts) lives in PostgreSQL.
- **`WAIT 1 100` after an important write:** "don't answer me until at least 1 replica has this
  write, or 100 ms have passed". It narrows the window, but doesn't close it (the replica can die
  too, and the timeout can pass), and every write gets slower. ElastiCache Serverless doesn't allow
  it.
- **If you truly can't lose writes, use a durable store:** PostgreSQL, or MemoryDB
  ([section 3](#where-it-runs-your-own-redis-vs-elasticache)).

**Loss 2: commands during the switch.** From the primary's death until the replica has taken over
and the clients have reconnected, which takes seconds, commands fail with connection errors.
Nothing is lost silently here: the caller gets an error. How to handle it is the same as for any
Redis outage ([Redis is down](#redis-is-down)):

- The Redis client **reconnects by itself**, with a growing delay and jitter
  ([section 6](#in-the-client-node-redis)). On ElastiCache the address stays the same: AWS points
  it at the new primary.
- Meanwhile commands **fail fast** instead of hanging, and each feature does its fallback: the rate
  limiter lets requests through, the session check answers 503.
- **Retry only commands that are safe to repeat.** `GET`, or `SET` with the same value, can simply
  be sent again. `INCR` can't: if the first try actually reached Redis before the connection broke,
  a retry counts twice. See [idempotent](glossary.md#idempotent).

#### Reason 2: data bigger than one machine (Redis Cluster)

A [cluster](glossary.md#cluster-redis-cluster) is several primaries that **together** hold one
dataset, each holding a part of the keys ([sharding](glossary.md#sharding)):

```
primary 1: slots     0 to  5460  (+ its replica)
primary 2: slots  5461 to 10922  (+ its replica)
primary 3: slots 10923 to 16383  (+ its replica)
```

**Which data structure:** not a tree. A tree is for searching by order ("all keys between A and
F"), and the cluster never needs that. It only needs "which server holds this exact key?", answered
in one step:

1. A [hash function](glossary.md#hash-function) turns the key name into a number:
   `CRC16("user:42:name") % 16384` gives a slot between 0 and 16383. The same name always gives the
   same slot.
2. A table of 16384 entries (an array: slot number to server) says which primary owns that slot.

It's the same idea as a [hash table](glossary.md#hash-table), like a JavaScript `Map`, only the
"buckets" are servers. Every client keeps a copy of the slot table.

**How it looks in code** (we won't use it; this is so you know the shape):

```ts
import { createCluster } from 'redis';

// A few known servers are enough: the client asks them for the full slot table.
const cluster = await createCluster({
  rootNodes: [{ url: 'redis://10.0.0.1:6379' }, { url: 'redis://10.0.0.2:6379' }],
  defaults: { password: '...' }, // settings for every server
})
  .on('error', (err) => logger.error({ err }, 'redis cluster error'))
  .connect();

// Used like a normal client. The client computes the key's slot and sends the command to the
// primary that owns it.
await cluster.set('user:42:name', 'Ann');

// A command with several keys only works if all keys are in the SAME slot. These two names hash
// to different slots, so Redis refuses with a CROSSSLOT error:
await cluster.mGet(['user:42:name', 'user:43:name']); // CROSSSLOT error

// Fix: a "hash tag". Only the part in {braces} is hashed, so keys sharing it share a slot, and
// one user's data stays on one server:
await cluster.set('{user:42}:name', 'Ann');
await cluster.set('{user:42}:sessions', '...');
```

When servers are added and slots move, a server that receives a command for a slot it no longer
owns answers `MOVED <slot> <other server>`. The client updates its slot table and resends, by
itself.

We won't need a cluster: our data fits comfortably in one small server.

#### Reason 3: different rules for different data (separate setups)

The eviction policy is one setting per server. A cache **should** lose old keys when full
(`allkeys-lru`), but sessions **must not** (`noeviction`). So larger systems run two completely
separate Redis setups, each with its own address, for example `REDIS_CACHE_URL` and
`REDIS_SESSION_URL`. The code decides which to use: the caching code gets a client connected to the
cache Redis, and the session code gets one connected to the session Redis. Why `volatile-lru`
doesn't solve this with one server: [The wrong eviction policy](#the-wrong-eviction-policy). What
we do: [One Redis for everything](#one-redis-for-everything).

### Under the hood: data structures

Not the exact implementation, only the core idea of what each feature is built on. Small values use
a compact packed format first, and switch to these once they grow.

| Feature           | Built on                                                    | So                                                                                           |
| ----------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| All keys          | A [hash table](glossary.md#hash-table)                       | `GET` by name is one step, whatever the number of keys. But keys have no order, which is why "find keys starting with `user:`" means scanning everything (`SCAN`) |
| Hash, set         | Hash tables                                                  | `HGET` a field, "is X in the set?": one step                                                |
| List              | A [linked list](glossary.md#linked-list) of small blocks     | Adding or removing at either end is instant (a queue: `LPUSH` + `RPOP` is first in, first out). Reaching the middle means walking |
| Sorted set        | A [skip list](glossary.md#skip-list) plus a hash table       | The skip list keeps members in score order (leaderboards, "top 10", sliding windows); the hash table finds one member's score in one step |
| Stream            | A [radix tree](glossary.md#radix-tree)                       | Ids start with a timestamp, so they arrive in order and share beginnings: compact, and a range by time is quick |
| Keys with a TTL   | A second hash table of expiry times                          | A key is checked when it's read (expired: deleted, as if missing), and a background task regularly removes expired keys nobody reads |
| Pub/sub channels  | A hash table: channel name to the list of subscribers        | Publishing finds the subscribers in one step and writes to each connection                 |
| Eviction          | Random [sampling](glossary.md#sampling)                      | See [Memory and persistence](#memory-and-persistence)                                       |
| AOF               | An append-only log: a file only ever added to at the end     | Writing is fast (no searching); replaying it rebuilds the data in order                     |
| Cluster           | A hash function plus a 16384-entry table                     | See [Reason 2](#reason-2-data-bigger-than-one-machine-redis-cluster)                       |

### If you know RxJS

| Redis feature         | RxJS analogy                 | Why                                                                                                    |
| --------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------ |
| Pub/sub               | `Subject`                    | Only current subscribers get a message; nothing is replayed to late ones                               |
| A key (`GET` / `SET`) | `BehaviorSubject`'s `.value` | Holds the current value, which anyone can read at any time. But it notifies nobody when it changes: you ask, it answers |
| Streams               | `ReplaySubject`              | Keeps past messages, and a reader can start from any point                                             |

The analogy breaks in one place: Redis is a separate server reached over the network, shared by many
processes, and every call can fail or time out. A subject lives inside one app's memory.

### Security

A password (`requirepass`) or users with permissions ([ACL](glossary.md#acl), Redis 6+), encryption
on the network ([TLS](glossary.md#tls), `rediss://`), and never reachable from the internet.

## 3. Compared with the alternatives

| Alternative          | Difference                                                                                                   | Pick it when                                              |
| -------------------- | ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------- |
| In-process `Map`     | Free and fastest, but each instance has its own, and it's lost on restart                                    | One instance only, or data each instance may keep for itself (a small local cache) |
| Memcached            | Strings only, no persistence, no pub/sub; uses several threads                                               | A plain, simple cache at very large scale                 |
| Kafka                | A durable log of events on disk that many consumers read and can re-read. Not a store you query by key       | Event streaming, many consumers, replay, audit            |
| SQS (and SNS)        | A managed queue that keeps each message until a consumer confirms it (see below)                             | Work that must happen reliably (our M10 events)           |
| PostgreSQL           | Durable and queryable, but slower per call                                                                   | Data that must not be lost                                |
| Valkey               | An open-source copy (fork) of Redis 7.2, started by the Linux Foundation in 2024 after Redis changed its licence. Same commands, same clients | Cloud services increasingly default to it, AWS ElastiCache included |

**What "keeps each message until a consumer confirms it" means (SQS).** A
[consumer](glossary.md#consumer) (one of our worker instances) takes a message from the queue. The
queue doesn't delete it; it only hides it from the other worker instances for a while (the
[visibility timeout](glossary.md#visibility-timeout)). When the worker has finished the work, for
example sent the email, it deletes the message. That's the confirmation, the [ack](glossary.md#ack).
If the worker crashes before that, the timeout runs out, the message becomes visible again, and
another worker instance retries it. So no message is lost. Redis pub/sub is the opposite: it
delivers once, to whoever is listening at that moment, and forgets.

### Where it runs: your own Redis vs ElastiCache

ElastiCache isn't an alternative to Redis: it's AWS **running** Redis for you. It supports three
engines: Valkey, Redis OSS and Memcached. Your code and the Redis client stay the same; only
`REDIS_URL` changes. The choice is who operates the server.

| Concern               | Your own Redis (a container, an EC2 machine, Kubernetes)    | ElastiCache                                                                                                  |
| --------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Setup and upgrades    | You install, patch and upgrade it                           | AWS does, in a weekly maintenance window you choose                                                          |
| Replicas and failover | You set up replicas and Sentinel yourself ([Reason 1](#reason-1-surviving-a-dead-server-primary-and-replicas)) | Replicas in other [availability zones](glossary.md#availability-zone) (separate data centres), with automatic failover: AWS promotes a replica and points the same address at it, and the Redis client reconnects |
| Backups               | You save snapshots yourself and store them somewhere safe   | Automatic daily [backups](glossary.md#backup), kept for the number of days you choose. A backup lets you restore the data after a disaster or a mistake (someone ran `FLUSHALL`), or start a new cache with the same data |
| Configuration         | `redis.conf`, arguments, `CONFIG SET`                       | [Parameter groups](glossary.md#parameter-group), a named set of settings attached to the cache. `CONFIG` is unavailable |
| Users and passwords   | `requirepass`, `ACL SETUSER`                                | An AUTH token (a password), or users and groups managed with [RBAC](glossary.md#rbac) through the AWS API: `ACL SETUSER` is unavailable. IAM authentication is also possible |
| Network               | Wherever you put it; keeping it private is your job          | Node-based caches live inside your [VPC](glossary.md#vpc) (your private network in AWS). Serverless can also have a public address (Valkey 9+, IAM authentication and TLS required) |
| Restricted commands   | None                                                        | No `CONFIG`, `SAVE`, `BGSAVE`, `SHUTDOWN`, `REPLICAOF`, `DEBUG` or ACL changes. Serverless also refuses `KEYS`, `SLOWLOG`, `MONITOR`, `CLIENT LIST`, `WAIT`, `PSUBSCRIBE` (pattern subscriptions) and others |
| Monitoring            | You collect the numbers yourself                            | [CloudWatch](glossary.md#cloudwatch) graphs and alarms (memory, CPU, evictions, connections) built in        |
| Cost                  | The machine only, plus your time to run it                  | Node-based: per node-hour, from creation until deleted. Serverless: per GB of data stored and per ECPU (a unit of compute and data transferred). Valkey is priced 20% lower than Redis OSS (33% lower for serverless) |

**ElastiCache comes in two kinds:**

- **Node-based:** you pick the server size (`cache.t4g.small`, ...) and the number of replicas, and
  pay per hour per server. You get more control and a predictable bill.
- **[Serverless](glossary.md#serverless):** you pick nothing. AWS adds and removes capacity by
  itself as traffic changes, and you pay for what you store and use, like AWS Lambda compared with
  a server you rent. There's less to tune, but more commands are blocked.

**MemoryDB** is the related AWS service. It's also Valkey and Redis OSS compatible, but every write
is additionally stored in a log spread over several availability zones, so it's **durable** and can
be an application's main database. ElastiCache is meant as a cache, or for data you can afford to
lose. Our sessions and rate limits can be lost (users log in again), so ElastiCache fits us.

**For this project:** we create no ElastiCache until the deploy milestone (M16, deferred); locally a
container plays its part. Choose Valkey there: same protocol, lower price.

## 4. How this project uses it

| Milestone | Use                                                     | Status            |
| --------- | ------------------------------------------------------- | ----------------- |
| M4        | Connection from the gateway                             | done              |
| M4, M5    | [Rate limiting](#rate-limiting)                         | done              |
| M5        | [Sessions](#sessions)                                   | store done, routes next |
| M4 onward | [Response cache](#response-cache)                       | planned           |
| M11       | [Lock for scheduled jobs](#lock-for-scheduled-jobs)     | planned           |
| M13       | [WebSocket fan-out](#websocket-fan-out)                 | planned           |

### Rate limiting

The gateway counts requests per IP address, at most 300 a minute. The counter is a key with a TTL,
for example `rl:default:203.0.113.7`, which Redis deletes after the minute. It must be in Redis, not
in each gateway's memory: with two gateway instances, each would allow 300, so the real limit would
be 600.

Login, registration and password reset have stricter limits, and they count twice: per IP address
and per email. For example, at most 5 logins in 15 minutes from one IP address, and at most 5 for
one email ([ADR 0018](../decisions/0018-rate-limiting.md)).

#### Why not let AWS do it?

Two AWS services can limit requests before they reach our code:

- **API Gateway** is an AWS product that sits in front of an API and passes the requests on. It has
  nothing to do with our gateway, which is an Express app we wrote. It can limit requests per second
  (AWS calls this throttling) for the whole API, for one endpoint, or per API key. An API key
  identifies a program that calls the API, not a visitor of a website.
- **[AWS WAF](glossary.md#waf)** is a firewall that reads each request and can block it. It can count
  requests per IP address.

Neither can do the limit per email:

|                               | API Gateway                      | AWS WAF                 | Ours, in Redis             |
| ----------------------------- | -------------------------------- | ----------------------- | -------------------------- |
| Per IP address                | no                               | yes                     | yes                        |
| Per email in the request body | no                               | no                      | yes                        |
| Time window                   | per second                       | 1, 2, 5 or 10 minutes   | any, such as 15 min or 1 h |
| A limit of exactly 5          | no, a target and not a guarantee | no, the lowest is 10    | yes                        |

WAF is also not exact: it usually notices within 30 seconds that someone is over the limit, but it
can take a few minutes. That is fine against a flood, but too late for the sixth password guess.

Why can't they count per email? They look at a request from the outside: the IP address, the path,
the headers. They don't know that `Ann@Example.com` and `ann@example.com` are the same person, or
that this request is a login to her account. Only our code knows that.

So the two solve different problems. Think of a concert: the guards at the gate keep a crowd from
storming in, and the person at the bar checks how many drinks you have had.

- **In front of the app** (WAF): stops a flood of requests before it uses up our servers.
- **In the app** (ours): rules that need to understand the request, such as "5 logins per email".

Big production systems often use both. We leave WAF out because it costs money every month and would
mostly repeat our limit per IP address ([ADR 0006](../decisions/0006-security-policy.md)). It could
be added later without changing our code. In December 2026 it costs $5 a month, plus $1 per rule and
$0.60 per million requests; the prices change in February 2027
([AWS WAF pricing](https://aws.amazon.com/waf/pricing/)).

If we did add it, we would not set it up by clicking in the AWS console. It would go into Terraform,
which describes the AWS setup in files: they are in Git, can be reviewed, and give `dev` and `prod`
the same setup.

### Sessions

After login (M5), the gateway receives the user's Cognito tokens: proof of who they are, valid for
API calls. It never gives the tokens to the browser, because a malicious script on the page (XSS)
could steal them. Instead it stores them in Redis under a long random **session id** and gives the
browser only that id, in an `HttpOnly` cookie that JavaScript can't read. On each request the
gateway reads the cookie and looks the session up in Redis to find the tokens.

The code is in `apps/gateway/src/session/session-store.ts`, the decisions are in
[ADR 0027](../decisions/0027-session-store.md). There are two kinds of keys:

| Key                                       | Type   | What is in it                                          |
| ----------------------------------------- | ------ | ------------------------------------------------------ |
| `session:<SHA-256 hash of the session id>` | String | One login: the user, the CSRF value and the tokens, as encrypted JSON |
| `user-sessions:<user id>`                 | Set    | The hashes of all logins of one user (phone, laptop)   |

Redis never sees the session id itself, only its hash. And the session is encrypted with a key that
only the gateway has. So someone who can read Redis finds nothing they could log in with.

**How long a session lives:**

- The session key has a **TTL that slides**: 24 hours, or 30 days if the user ticked "remember me".
  Every request from the user, or the FE's heartbeat call, starts it again.
- It never goes past **365 days after the login**, however often the session is used. Cognito's
  refresh token is valid that long too. When the short-lived access token runs out, the gateway uses
  the refresh token, server-side, to get a new one. The user notices nothing.
- Redis enforces both limits. On each request the gateway sets the smaller one of the two: 360 days
  after the login, that is no longer 30 days, but only 5.

**Extending a session without bringing it back.** Ann logs out in one tab while a request from
another tab is still running:

| Step | Request in tab 1                | Logout in tab 2        |
| ---- | ------------------------------- | ---------------------- |
| 1    | Reads the session               |                        |
| 2    |                                 | Deletes the session    |
| 3    | Starts its 24 hours again       |                        |

With `SET` in step 3, the session would be back, and Ann would still be logged in. `EXPIRE` only
changes a key that exists: here it answers `0` and does nothing.

**Log out everywhere.** The gateway reads the user's set and deletes every session in it, so every
device is logged out at once. It also happens after a password reset or when an account is deleted.
[Sets](#sets-the-sessions-of-one-user) shows the commands, and a mistake that is easy to make there.

### Response cache

Some answers are expensive to build but asked for often, for example the first page of posts on the
home page. The gateway can store the finished answer in Redis for, say, 60 seconds. During that
time the same request is answered from Redis, without calling the `blog` service and its database.
The price: a new post may appear up to 60 seconds late.

### Lock for scheduled jobs

The worker service runs jobs on a timer, for example "every night at 03:00, delete accounts that
were never confirmed". In production two worker instances run, and both timers fire at 03:00.
Without coordination both run the job: double work, or two copies of every email. So each instance
first tries:

```
SET lock:purge-accounts <random token> NX PX 30000
```

- `NX`: set only if the key doesn't exist yet. Only the first instance succeeds and runs the job.
  The other gets "not set", sees the lock is taken, and skips.
- `PX 30000`: the lock expires after 30 seconds, so a crashed instance can't block the job forever.
- The random token is the holder's name tag, so it can release **only its own** lock, with the Lua
  script in [Lock released by the wrong instance](#lock-released-by-the-wrong-instance).

**If the instance holding the lock crashes halfway, does anyone finish the job?** Not until the
next scheduled time. At 03:00 worker 1 takes the lock and worker 2 skips. Worker 1 crashes at 03:05.
Worker 2 doesn't try again: it already decided to skip, and its timer next fires tomorrow at 03:00.
For "delete old unconfirmed accounts", a day's delay is harmless. When it isn't, the usual fixes are:

- **Run the job more often** (every 15 minutes instead of daily), in small batches that are safe to
  repeat. A crash then delays the work by 15 minutes, not a day.
- **Let the timer only hand out the work, and let a queue (SQS) carry it.** This is for every run,
  not only after a failure. At 03:00 the instance holding the lock only **finds** the work (say 40
  unconfirmed accounts) and puts one message per account into an SQS queue. That takes a second, so
  a crash in the middle is unlikely. The worker instances then take the messages and delete the
  accounts. If deleting one account fails, SQS shows that message again after the visibility
  timeout (minutes, not a day), and another worker instance retries it. After a few failed tries
  it lands in the [dead-letter queue](glossary.md#dead-letter-queue) for a human. The schedule
  decides **when** work starts; the queue makes sure each piece **finishes**.

**What if the job takes longer than the lock lasts?** Then the lock expires while the job is still
running, and an instance whose timer fires could start the same job. Three answers, usually
combined:

1. **A lock that lasts longer than the job ever should**, for example 10 minutes for a job that
   normally takes 1. Simple, but a crashed holder then blocks the job for those 10 minutes.
2. **Renew the lock while working**, a [lease](glossary.md#lease). Yes, it's a `setInterval`:

   ```ts
   // Extend only if it's still mine (the same token check as the release script).
   const EXTEND = `
     if redis.call('GET', KEYS[1]) == ARGV[1] then
       return redis.call('PEXPIRE', KEYS[1], ARGV[2])
     end
     return 0`;

   const timer = setInterval(async () => {
     const extended = await redis.eval(EXTEND, {
       keys: ['lock:purge-accounts'],
       arguments: [myToken, '30000'],
     });
     if (extended === 0) {
       stopTheJob(); // we lost the lock (it expired and someone else has it): stop at once
     }
   }, 10_000);

   try {
     await runTheJob();
   } finally {
     clearInterval(timer);
     await releaseLock(); // the release script, below
   }
   ```

   Every 10 seconds the lock gets 30 more seconds. If the instance crashes, the interval stops with
   it, and the lock expires within 30 seconds. One catch: the interval only fires if Node's event
   loop is free. A long synchronous loop in the job blocks the timer, and the lock expires anyway,
   so the job must work in `await`ed steps.
3. **Make the job safe to run twice** ([idempotent](glossary.md#idempotent)) and do it in small
   batches: "delete up to 100 unconfirmed accounts, repeat". If two instances overlap, the second
   simply finds less to do, and nothing breaks. This is the real safety net, because no lock in a
   distributed system is perfect.

### WebSocket fan-out

Users' browsers keep a WebSocket open to one of the notifications instances. A new comment may
arrive on instance 1 while the post's readers are connected to instance 2. Instance 1 publishes the
event to a Redis channel. Every instance is subscribed, receives it, and pushes it to its own
connected users.

### One Redis for everything

Decided for this project (to be recorded in ADR 0017 with #97): one Redis. The data is small, the
budget is tight, and a second server would be complexity this demo doesn't need. We keep
`noeviction`, give every key a TTL, and set `maxmemory` well above what we use. The code still keeps
the cache and the sessions in separate modules, so moving the cache to its own Redis later means
changing one URL, not the code.

Locally Redis runs in `compose.yaml` with a password and no volume, so its data is gone after a
`docker compose down`. The Node client is [`redis`](https://github.com/redis/node-redis)
(node-redis), the official one.

## 5. Pitfalls and production concerns

### Treating it as the main copy of data

A crash or a failover can lose the last writes
([Loss 1](#can-something-be-lost-in-a-failover-and-how-do-you-handle-it)). Keep only data you can
lose or rebuild in Redis; the real data lives in PostgreSQL.

### Redis is down

If Redis stops answering, every request that uses it waits, and soon every request is stuck. Three
defences:

1. **Timeouts:** a command that takes too long counts as failed.
2. **[Fail fast](glossary.md#fail-fast), with no offline queue.** The Redis client (the `node-redis`
   object in our gateway) has a feature called the offline queue. While it's disconnected from
   Redis, it doesn't reject the commands our code sends; it keeps them in a list in memory and sends
   them once Redis is back. That sounds helpful, but during an outage every request waits for its
   command, so every request hangs. And if Redis is gone for minutes, the list grows until the
   gateway runs out of memory. With the queue turned off, a command fails at once with an error, and
   our code decides what to do (defence 3).
3. **Decide per feature what a failure means.**
   - The general rate limit [fails open](glossary.md#fail-open): if it can't count, it lets the
     request through. A minute without that limit is better than refusing every user.
   - The limits for login, registration and password reset [fail closed](glossary.md#fail-closed):
     they refuse with 503. Without a limit, passwords could be guessed freely.
   - Sessions [fail closed](glossary.md#fail-closed): if the gateway can't read the session, it
     can't know who the user is, so it must refuse (503) rather than guess.

   Think of a power cut: the fire exit opens (open), the bank vault stays locked (closed).

### Checking Redis in readiness

All gateway instances share the one Redis. If readiness included it, a Redis outage would make every
instance "not ready" at once, and the load balancer would have nowhere to send traffic: a full
outage, where defence 3 of [Redis is down](#redis-is-down) would have kept the site mostly working.
So we keep Redis out of readiness (#97, step 5).

### Keys without a TTL

Every temporary key must expire. Example: one rate limit key per client IP. Without a TTL, a million
different IPs leave a million keys forever. Memory fills up, and with `noeviction` every new write
fails, so rate limiting and logins break. The fix: give every temporary key a TTL when it's created,
and set `maxmemory` ([section 6](#on-the-server)), so Redis applies its policy before the operating
system kills it.

### The wrong eviction policy

With one Redis holding sessions, rate limit counters and cache entries together, every policy hurts
something when memory is full:

- `allkeys-lru` may delete a **session** nobody used for a while. That user is suddenly logged out
  for no visible reason.
- `noeviction` refuses new writes, including new **cache** entries, which should simply have pushed
  out old ones.
- `volatile-lru` looks like the answer. The idea: it only ever deletes keys that have a TTL, so you
  give cache keys a TTL and give sessions none, and then only cache keys can be deleted. But our
  sessions **need** a TTL: a session must end after some time without activity
  ([Sessions](#sessions)). Once they have one, they're in the deletable group too, so
  `volatile-lru` doesn't protect them.

That's why larger systems use two Redis setups
([Reason 3](#reason-3-different-rules-for-different-data-separate-setups)). For us, one Redis with
`noeviction` is enough, as long as every key has a TTL and `maxmemory` is well above what we use
([One Redis for everything](#one-redis-for-everything)).

### Slow commands

`KEYS *`, very large values, and commands that touch every element of a huge set block the single
cashier. Use `SCAN` and keep values small. To find the culprits, read the **slow log**: Redis records
every command slower than a limit (10 ms by default) in a short list in memory. `SLOWLOG GET 10`
shows the last ten, with how long each took and its arguments.

### Hot key

One [hot key](glossary.md#hot-key) that a huge share of traffic uses (a global counter, the home page
cache) overloads the one server that holds it, even in a cluster. Split it into several keys, or
cache it briefly inside each instance.

### Cache stampede

The home page's posts are cached for 60 s and read 1000 times a second. At 12:00:00 the key expires.
In the next 50 ms, the 50 requests that arrive all find it missing, and all 50 query the database at
once for the same data. The database slows down for everyone
([cache stampede](glossary.md#cache-stampede)). Two fixes:

- **[Jitter](glossary.md#jitter):** add a small random amount to each TTL. How keys end up "cached
  together": after a deploy or a Redis restart the cache is empty. The first visitors at 12:00 fill
  50 keys within the same second (the home page, the first post pages, the sitemap), all with a
  60 s TTL. So all 50 expire at 12:01:00 at the same moment, are rebuilt together, and expire
  together again at 12:02:00, in waves. With a TTL of 60 s plus a random 0 to 10 s, they expire
  spread over 10 seconds, and the waves smooth out.
- **A short lock:** the first request that misses takes a lock and rebuilds the value. The others
  wait a moment, or get the old value, instead of all querying the database.

### Lock released by the wrong instance

The same nightly job, told as a story. Two worker instances, worker 1 and worker 2, and the lock
lasts 30 seconds.

| Time  | Who      | What happens                                                                                      |
| ----- | -------- | ------------------------------------------------------------------------------------------------- |
| 03:00:00 | Worker 1 | Takes the lock: `lock:job = "token-1"`, expires at 03:00:30                                    |
| 03:00:30 | Redis    | Worker 1's job is slow and still running. The lock expires by itself and is deleted              |
| 03:00:31 | Worker 2 | Finds no lock, so takes it: `lock:job = "token-2"`, and starts the job                           |
| 03:00:40 | Worker 1 | Finishes. It wants to release "its" lock and sends `DEL lock:job`. But the key now holds **worker 2's** lock, so worker 1 deletes worker 2's lock |
| 03:00:41 | Any      | The lock is free while worker 2 is still working, so a third run can start: exactly what the lock was meant to prevent |

The fix: before deleting, worker 1 must check "does the lock still hold **my** token?" At 03:00:40
the answer would be "no, it holds `token-2`", and worker 1 would leave it alone.

That check can't be done safely from Node, because it takes two commands: `GET lock:job`, compare in
Node, then `DEL lock:job`. Between the `GET` and the `DEL`, the lock can expire and be taken by
worker 2: the same mistake, in a smaller gap. So the check and the delete run inside Redis, as one
step, in a [Lua script](#lua-scripts):

```lua
-- KEYS[1] is the lock key, ARGV[1] is my token
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])   -- still mine: release it
end
return 0                              -- someone else's now: leave it alone
```

### Pub/sub used for work that must happen

Pub/sub has no memory. During a deploy, a notifications instance restarts and is disconnected for 2
seconds. Every comment event published in those 2 seconds is gone for good. For a "new comment"
pop-up that's acceptable, because the comment is in the database and appears on the next page load.
For work that **must** happen, it isn't: sending the confirmation email, putting a new post into
search. A lost event there means a user who never gets their email. That work goes through SQS,
which keeps each message until a worker confirms it
([section 3](#3-compared-with-the-alternatives)), retries it, and moves it to a
[dead-letter queue](glossary.md#dead-letter-queue) after repeated failures, so nothing disappears
silently.

### One connection can't both subscribe and run commands

Redis matches answers to commands by order: the first answer on a connection belongs to the first
command sent, the second to the second, and so on. A subscribed connection breaks that rule, because
Redis can push a message down it at any moment, without being asked. If you then sent `GET name` on
the same connection, the next thing to arrive could be a pushed comment event instead of the answer
to your `GET`, and the Redis client couldn't tell which is which. So once a connection runs
`SUBSCRIBE`, Redis allows only subscribe-related commands on it. It's like a phone line put on a
radio broadcast: it can only listen now, and to make a normal call you need a second line.

**Why we'll need it:** in M13 the notifications service **listens** for comment events (a subscribed
connection) and also runs **normal commands**, at least `PUBLISH` to send events. So it opens two
connections: one for normal commands, and one only for subscribing. In node-redis,
`client.duplicate()` creates the second client with the same settings.

### Reachable from the internet

Bots constantly scan for open Redis ports and take the servers over. Keep it in a private network,
require a password or ACL users, and use TLS. Locally our port is bound to `127.0.0.1`.

### Password in the URL

Logging the URL, or a config error that prints it, leaks the password. Never log the value; our
`ConfigError` prints variable names only.

## 6. Commands cheat sheet

**One package.** The project talks to Redis only through **node-redis** (npm package `redis`), the
official client from the Redis company. The other popular one is **ioredis**; an interviewer may
mention it, and the ideas are the same, only the method names differ a little.

How node-redis maps commands to methods: every Redis command is a method with the same name in
camelCase (`HSET` is `hSet`, `SMEMBERS` is `sMembers`). Options such as `EX` or `NX` go in an
object as the last argument. Every method returns a promise. Redis stores **strings**, so a number
you saved comes back as a string from `get` (`'5'`, not `5`); counters (`incr`) are the exception
and return a number.

### The table

| Command                                     | What it does                                                                   | node-redis call                                    | Used here for                                                              |
| ------------------------------------------- | ------------------------------------------------------------------------------ | -------------------------------------------------- | -------------------------------------------------------------------------- |
| `SET` (with `EX`, `PX`, `NX`, `XX`)         | Store a value; optionally with an expiry, optionally only if the key is absent (`NX`) or exists (`XX`) | `set(key, value, { expiration: { type: 'EX', value: 60 }, condition: 'NX' })` | [Sessions](#sessions), [cache](#response-cache), [lock](#lock-for-scheduled-jobs) |
| `GET`                                       | Read a value, `null` if missing                                                | `get(key)`                                         | Sessions, cache                                                            |
| `GETDEL`                                    | Read a value and delete the key, in one step                                   | `getDel(key)`                                      | Logout                                                                     |
| `EXISTS`                                    | `1` if the key exists, `0` if not                                              | `exists(key)`                                      | Finding expired sessions in a user's set                                   |
| `INCR`                                      | Add 1 to a counter and return the new value, atomically                        | `incr(key)`                                        | [Rate limiting](#rate-limiting)                                            |
| `EXPIRE`                                    | Set or reset a key's TTL in seconds; never creates a key                       | `expire(key, 60)`                                  | Sliding session expiry, rate limit window                                  |
| `TTL`                                       | Seconds left; `-1` no expiry, `-2` no key                                      | `ttl(key)`                                         | Debugging, tests                                                           |
| `DEL`                                       | Delete one or more keys                                                        | `del(key)` or `del([k1, k2])`                      | "Log out everywhere"                                                       |
| `HSET` / `HGET` / `HGETALL`                 | Fields inside one key (like a small object)                                    | `hSet(key, obj)`, `hGet(key, field)`, `hGetAll(key)` | Not used for sessions, see [Hashes](#hashes-fields-inside-one-key)       |
| `SADD` / `SMEMBERS` / `SREM`                | A set of unique strings: add, list, remove                                     | `sAdd`, `sMembers`, `sRem`                         | The hashes of one user's sessions                                          |
| `ZADD` / `ZRANGE`                           | A set sorted by a score                                                        | `zAdd(key, [{ score, value }])`, `zRange(...)`     | Not used here; leaderboards, sliding-window rate limits                    |
| `PUBLISH` / `SUBSCRIBE`                     | Send to / listen on a channel, fire and forget                                 | `publish(ch, msg)`, `subscribe(ch, listener)`      | [WebSocket fan-out](#websocket-fan-out)                                    |
| `MULTI` / `EXEC`                            | Run several commands as one block                                              | `multi().incr(k).expire(k, 60).exec()`             | Storing a new session, "log out everywhere"                                |
| `WATCH`                                     | Cancel the next `EXEC` if a key changed meanwhile                              | `watch(key)`, then `multi()...exec()`              | Not planned; good to know ([WATCH](#watch))                                |
| `EVAL`                                      | Run a Lua script atomically                                                    | `eval(script, { keys, arguments })`                | Releasing and extending the lock                                           |
| `DELEX` (Redis 8.4+)                        | Delete only if the value matches                                               | `delEx(key, { condition: 'IFEQ', matchValue })`    | A Lua-free way to release the lock                                         |
| `SCAN`                                      | Walk through keys in small batches                                             | `scanIterator({ MATCH, COUNT })`                   | Admin and debugging, never on the request path                             |

### The client itself

Every service does these steps once, at startup and shutdown. In our code they live in the shared
factory (#97, step 3).

```ts
import { createClient } from 'redis';

const client = createClient({ url: config.REDIS_URL });

// Without this listener, the first disconnect would throw and crash the service
// (see "In the client" in the next section).
client.on('error', (err) => logger.error({ err }, 'Redis client error'));

await client.connect(); // opens the connection; commands can be sent after this

// ... use it ...

await client.close(); // on shutdown: lets commands already sent finish, then closes
// client.destroy();  // closes at once; commands still waiting fail
```

### Strings, counters and expiry

```ts
// SET with EX: a session that disappears after 24 hours (86 400 seconds) unless extended.
// `hash` is the SHA-256 hash of the session id, `encrypted` the encrypted JSON.
await client.set(`session:${hash}`, encrypted, {
  expiration: { type: 'EX', value: 86_400 },
}); // 'OK'

// GET: read it back. Strings in, strings out: decrypt and parse it yourself.
const stored = await client.get(`session:${hash}`); // null if it expired or never existed

// EXPIRE: the "sliding" part. On every request, start the 24 hours again.
await client.expire(`session:${hash}`, 86_400); // 1 if the key exists, 0 if not
// Careful: with 0 seconds, EXPIRE deletes the key, and still answers 1.

// TTL: how long is left.
await client.ttl(`session:${hash}`); // e.g. 86_312; -1 = no expiry set; -2 = key doesn't exist

// SET with XX and KEEPTTL: change a session only if it still exists, and keep its expiry.
await client.set(`session:${hash}`, changed, {
  condition: 'XX',
  expiration: 'KEEPTTL',
}); // 'OK', or null if the session is gone

// GETDEL: logout. Returns the value and deletes the key in one step.
await client.getDel(`session:${hash}`); // the value, or null if it was already gone

// SET with NX (+ PX in milliseconds): take the lock only if nobody holds it.
const token = crypto.randomUUID(); // proves later that the lock is ours
const gotIt = await client.set('lock:purge-accounts', token, {
  condition: 'NX',
  expiration: { type: 'PX', value: 30_000 },
});
// 'OK' = we hold it; null = someone else does, skip this run

// INCR: count a request. Creates the key at 0 first if missing, so the first call returns 1.
const count = await client.incr(`rate:${ip}`); // 1, 2, 3, ... (a number)

// DEL: accepts one key or an array; returns how many were really deleted.
await client.del(`session:${hash}`); // 1
await client.del([`session:${hashA}`, `session:${hashB}`]); // 2
```

You will often see the shorter `{ EX: 60, NX: true }` in examples. It still works, but node-redis
marks it as deprecated.

### Hashes: fields inside one key

```ts
// HSET: several fields at once from an object. Returns how many fields were new.
await client.hSet('user:42', { name: 'Ann', locale: 'bg' }); // 2

// HGET: one field.
await client.hGet('user:42', 'locale'); // 'bg', or null

// HGETALL: every field as an object. A missing key gives {}, not null: check for that.
await client.hGetAll('user:42'); // { name: 'Ann', locale: 'bg' }
```

Why a hash instead of `SET` with JSON: you can read or change one field without loading and
rewriting the whole value. The catch: a TTL applies to the whole key, not to single fields (Redis
7.4+ added per-field expiry, `HEXPIRE`, rarely needed).

Why our sessions are JSON and not a hash: we always read the whole session, and we encrypt it as one
text. There is also a trap: `HSET` **creates** a key that doesn't exist. Say the gateway stores a new
access token in a session that was deleted a moment ago. That would leave half a session in Redis,
with one field and no expiry, forever.

### Sets: the sessions of one user

```ts
// SADD: remember that user 42 has this session. Adding a hash that is already there does nothing.
await client.sAdd('user-sessions:42', hash); // 1 if new, 0 if it was already there

// SMEMBERS: the hashes of all the user's sessions, in no particular order. [] if there is no set.
const hashes = await client.sMembers('user-sessions:42'); // ['hashA', 'hashB']

// SREM: a normal logout removes just this one hash from the set.
await client.sRem('user-sessions:42', hash); // 1 if it was there

// "Log out everywhere": delete the sessions, and take exactly these hashes out of the set.
// DEL needs the keys, SREM needs the hashes. Both refuse an empty list, so check for that first.
await client
  .multi()
  .del(hashes.map((h) => `session:${h}`))
  .sRem('user-sessions:42', hashes)
  .exec();
```

**Why not simply delete the whole set?** Because a login can happen between reading and deleting:

| Step | "Log out everywhere"                  | Login on a new phone                  |
| ---- | ------------------------------------- | ------------------------------------- |
| 1    | Reads the set: `[A, B]`               |                                       |
| 2    |                                       | Stores session `C`, adds `C` to the set |
| 3    | Deletes `A`, `B` and **the whole set** |                                       |

Session `C` now works, but it is in no set. The next "log out everywhere" can't find it. With `SREM`,
only `A` and `B` leave the set, and `C` stays. An empty set needs no deleting: Redis removes it
together with its last member.

**Expired sessions stay in the set.** Redis deletes the key of an expired session, but it doesn't know
that a set somewhere contains its hash. So at each login, we ask with `EXISTS` which sessions are
still there, and remove the other hashes. The set also has a TTL of 365 days, for users who never
come back.

### Sorted sets

Not used in this project, but a common interview example. Each member has a number (the score) and
Redis keeps them in score order.

```ts
// ZADD: add or update members with their score.
await client.zAdd('views', [
  { score: 120, value: 'post:1' },
  { score: 300, value: 'post:2' },
]);

// ZRANGE with REV: the top 3, highest score first.
await client.zRange('views', 0, 2, { REV: true }); // ['post:2', 'post:1']
```

### Pub/sub

```ts
// A connection that subscribes can't run normal commands, so take a second one
// (see "One connection can't both subscribe and run commands" in Pitfalls).
const subscriber = client.duplicate();
subscriber.on('error', (err) => logger.error({ err }, 'Redis subscriber error'));
await subscriber.connect();

// SUBSCRIBE: the listener runs for every message on the channel, from now on.
await subscriber.subscribe('comments', (message, channel) => {
  const event = JSON.parse(message);
  // push it to the browsers connected to this instance
});

// PUBLISH, from any instance, on the normal connection.
await client.publish('comments', JSON.stringify(event)); // how many subscribers received it
```

### Several commands as one block: MULTI and EXEC

```ts
// The rate limit: count the request and start the 60 s window in one block, so no other client's
// command can run in between. The 'NX' mode of EXPIRE (Redis 7+) sets the expiry only if the key
// has none yet, so the window starts at the first request and isn't pushed back by later ones.
const [count] = await client
  .multi()
  .incr(`rate:${ip}`)
  .expire(`rate:${ip}`, 60, 'NX')
  .exec(); // an array: one answer per command, in order

if (Number(count) > 100) throw new TooManyRequestsError();
```

### WATCH: cancel if someone changed the key

```ts
import { WatchError } from 'redis';

// Buy one item: read the stock, decide in JavaScript, write only if nobody changed it meanwhile.
await client.watch('stock:item-1');
const stock = Number(await client.get('stock:item-1'));
if (stock <= 0) {
  await client.unwatch(); // give up; stop watching
  throw new OutOfStockError();
}
try {
  await client.multi().decr('stock:item-1').exec();
} catch (err) {
  if (err instanceof WatchError) {
    // Someone changed the stock between WATCH and EXEC: nothing ran. Read again and retry.
  }
  throw err;
}
```

The watch belongs to the **connection**, not to your function. If two requests share one client
and both call `watch` at the same time, they disturb each other. For code like this under load,
node-redis offers a [pool](glossary.md#connection-pool) (`createClientPool`), so each attempt gets
its own connection. In practice
a Lua script or `DELEX` is usually simpler ([WATCH or Lua?](#watch-or-lua)).

### Lua: EVAL

```ts
// Release the lock only if it still holds OUR token. GET and DEL run inside Redis as one step,
// so no other instance can take the lock in between
// (see "Lock released by the wrong instance" in Pitfalls).
const RELEASE = `
  if redis.call('GET', KEYS[1]) == ARGV[1] then
    return redis.call('DEL', KEYS[1])
  end
  return 0`;

await client.eval(RELEASE, { keys: ['lock:purge-accounts'], arguments: [token] }); // 1 or 0
```

Keys go in `keys` and other values in `arguments`, never glued into the script text: Redis then
knows which keys the script touches (needed in a cluster), and a value can't change the script
(the same idea as SQL parameters).

### DELEX: the same release without Lua (Redis 8.4+)

```ts
// Delete only if the value equals our token. One command, so it's atomic by itself.
await client.delEx('lock:purge-accounts', { condition: 'IFEQ', matchValue: token }); // 1 or 0
```

Newer and shorter than the Lua script, but ElastiCache Serverless blocks `DELEX` and older Redis
versions don't have it. Interviewers will still expect the Lua answer.

### SCAN: walking through keys safely

```ts
// Count the sessions without blocking Redis. Each round returns a batch (an array) of key names;
// COUNT is a hint for the batch size, not a promise.
let total = 0;
for await (const keys of client.scanIterator({ MATCH: 'session:*', COUNT: 100 })) {
  total += keys.length;
}
```

`KEYS session:*` would give the same answer, but in one go: with millions of keys it blocks Redis
for seconds, and every other client waits ([one command at a time](#one-command-at-a-time)). A key
may appear twice during a `SCAN`, so make what you do with each key safe to repeat.

## 7. Settings you almost always configure

Defaults below were read from Redis 8.12 (`CONFIG GET <name>`) and from the node-redis 6.4 docs.

### On the server

Where to set them: as arguments of `redis-server` (our `compose.yaml` passes `--requirepass` this
way), in a `redis.conf` file, or on AWS in an ElastiCache parameter group. `CONFIG SET` changes a
running server, but the change is lost on restart.

| Setting                          | Default                    | Set it to                                                                    | Why                                                                                                       |
| -------------------------------- | -------------------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `maxmemory`                      | `0` (no limit)             | About 75% of the memory the machine or container has, for example `--maxmemory 200mb` in a 256 MB container | Without a limit, Redis grows until the operating system or Docker kills it, and everything in memory is gone. The spare 25% is for saving snapshots: Redis [forks](glossary.md#fork) (copies itself), and every key that changes while the copy writes the file needs extra memory ([copy-on-write](glossary.md#copy-on-write)). ElastiCache sets `maxmemory` from the node size minus `reserved-memory-percent` (default 25%; AWS suggests 30% for small and 50% for micro nodes) |
| `maxmemory-policy`               | `noeviction`               | Sessions, locks, rate limits: `noeviction`. Pure cache: `allkeys-lru` or `allkeys-lfu` | What happens when `maxmemory` is reached ([The wrong eviction policy](#the-wrong-eviction-policy)). On ElastiCache the parameter docs list `volatile-lru` as the default (checked for Redis OSS 4.0.10 and Valkey 9; confirm it for the version you deploy) |
| `maxmemory-samples`              | `5`                        | Leave it                                                                     | How many random keys eviction compares ([Memory and persistence](#memory-and-persistence))               |
| `requirepass`, or ACL users      | none                       | Always a password. Better: one ACL user per service with only the commands it needs (`ACL SETUSER gateway on >pw ~* +@all -@dangerous`) | The official Docker image turns `protected-mode` off and listens on every network interface (`bind *`). Without a password, anyone who reaches the port can read, delete or take over everything. On ElastiCache, users are created through the AWS API (RBAC), not with `ACL SETUSER` |
| TLS (`tls-port`, certificates)   | off                        | On in production (ElastiCache "in-transit encryption"); clients use `rediss://` | Otherwise the password and session data cross the network in plain text                                 |
| Persistence: `save`, `appendonly`, `appendfsync` | RDB on (`save 3600 1 300 100 60 10000`), `appendonly no`, `appendfsync everysec` | Cache or rate limits only: `save ""` (off). Data worth keeping across restarts: `appendonly yes` with `everysec` | Every snapshot forks the process, costing memory and CPU, which is wasted on data you can lose. `everysec` loses at most about one second of writes; `always` is safer but much slower |
| `slowlog-log-slower-than`, `slowlog-max-len` | `10000` µs (10 ms), `128` entries | Often lower, for example `1000` µs (1 ms); read with `SLOWLOG GET 10` | Finds the commands that make everyone wait ([Slow commands](#slow-commands)). ElastiCache Serverless refuses `SLOWLOG`; use its CloudWatch metrics instead |
| `timeout` (idle clients)         | `0` (never closed)         | Usually leave `0`; a few minutes if connections might leak                  | Closes connections nobody has used for that long. Redis clients reconnect by themselves, but it adds errors to the logs |
| `tcp-keepalive`                  | `300` s                    | Leave it                                                                     | Notices clients that vanished without closing their connection ([keepalive](glossary.md#keepalive))    |
| `maxclients`                     | `10000`                    | Leave it, but count: instances x connections each                           | Counts **connections**, not users. Each service instance opens one connection (or a small pool) and sends every user's commands through it, so 20,000 users on 2 gateway instances are about 2 connections. Past the limit, new connections are refused |

**The container memory limit** (compose `mem_limit`, Kubernetes `resources.limits.memory`, planned
for M15) must be higher than `maxmemory`. Otherwise the container is killed before Redis ever gets
to evict keys or refuse writes.

### In the client (node-redis)

Set as options of `createClient`. Our choices land in the shared factory (#97, step 3).

| Option                       | Default                                           | Set it to                                                          | Why                                                                                                     |
| ---------------------------- | ------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| `url`                        | none                                              | From config (`REDIS_URL`); `rediss://` turns TLS on                | One variable holds host, port, password and TLS                                                         |
| An `'error'` listener        | none                                              | Always: `client.on('error', ...)`, logging the error               | The Redis client emits `'error'` on every disconnect. A Node `EventEmitter` with no `'error'` listener **throws**, which ends in our crash handlers: one Redis hiccup would kill the whole service |
| `disableOfflineQueue`        | `false`                                           | `true` when Redis is on the request path                           | Defence 2 of [Redis is down](#redis-is-down): commands fail at once while disconnected, instead of waiting in memory and making requests hang |
| `socket.reconnectStrategy`   | A growing delay ([backoff](glossary.md#backoff)) up to 2 s, plus 0 to 200 ms random [jitter](glossary.md#jitter) | The default is fine, or your own function with the same idea | The growing delay gives a struggling Redis room to recover; the cap keeps reconnecting quick once it's back. The jitter stops every instance from reconnecting at the same millisecond after a Redis restart and overloading it again ([thundering herd](glossary.md#thundering-herd)). If Redis is down, the default keeps trying **forever**. One exception: after a `SocketTimeoutError` it doesn't reconnect, but that error only exists if you turn on `socket.socketTimeout` (next row) |
| `socket.socketTimeout`       | not set                                           | Leave it unset                                                     | Not the command timeout: it closes the whole connection on purpose if no data at all passes for that long, and the default reconnect strategy then gives up, leaving the client closed until your code reconnects it. Keepalive (below) solves the same problem without that trap |
| `commandOptions.timeout`     | `5000` ms (since v6)                              | Lower on the request path, for example a few hundred ms           | A slow Redis must not make every request slow. By default it only covers commands still waiting to be sent. With `rejectInFlight: true` it also covers sent ones, but then a `TimeoutReadError` means the command **may still have run** (an `INCR` may have counted) |
| `socket.connectTimeout`      | `5000` ms                                         | Leave it, or a little lower                                        | How long one connection attempt may take before it counts as failed                                     |
| `socket.keepAlive`, `keepAliveInitialDelay` | `true`, `30000` ms                  | Leave them                                                         | Finds a silently dead connection with small probes, before a user's request is sent into it. Full story below the table |
| `pingInterval`               | none                                              | Only if something in between closes idle connections (some cloud proxies) | A regular `PING` keeps the connection from looking idle                                              |
| `name`                       | none                                              | The service name, for example `gateway`                            | `CLIENT LIST` on the server then shows which service each connection belongs to                        |

#### Dead connections and keepalive

Between the gateway and Redis there can be devices that track every open connection: firewalls, NAT
gateways, cloud network devices. Each keeps a table of open connections, and to save memory it
**forgets** connections that have been silent for a while (an AWS NAT gateway, for example, after
about 6 minutes). From then on it silently **throws away** every packet on that connection, and it
tells neither side.

A night with no traffic:

```
gateway: "my connection to Redis is open"    firewall: forgot it    Redis: "my connection is open"
```

Both ends believe the connection is fine, but it's dead. In the morning, the first user's request
sends `GET session:...` into it. The packets disappear and no error comes back. The command has
already been **sent**, so `commandOptions.timeout` doesn't cover it (that one only covers commands
not yet sent). The operating system keeps resending for up to about 15 minutes before it declares
the connection dead, and that user's request hangs all that time.

**TCP [keepalive](glossary.md#keepalive)** prevents this. After 30 s of silence (`keepAliveInitialDelay`),
the operating system sends a tiny empty probe, "are you still there?":

- **On a live connection** the probe is answered. The firewall sees traffic and keeps remembering
  the connection, so it's never forgotten in the first place.
- **On an already-dead connection** the probes get no answer. After a few tries the operating system
  declares the connection dead, node-redis gets an error and reconnects, before any real user command
  is sent into it.

So keepalive both keeps connections alive and finds the dead ones early, which is what "finds a
silently dead connection before a user's request is sent into it" means. It's on by default in
node-redis; just don't turn it off.

## 8. Interview questions

**What do you configure first on a new production Redis?**
`maxmemory` below the machine's memory, a `maxmemory-policy` that fits the data (`noeviction` for
sessions, LRU for a cache), authentication (ACL users), TLS, a private network, and persistence
chosen per kind of data. On the Redis client: an `'error'` listener, timeouts, and a reconnect
strategy with backoff and jitter.

**Why is Redis so fast?**
Data is in memory, the data structures are simple and well optimised, and commands run on one
thread, so no time is spent on locks between them. The network round trip usually costs more than
the command itself.

**If it is single-threaded, how does it handle thousands of clients?**
An event loop, like Node: while it waits for one client's network data, it serves others. Each
command is very short. Newer versions also use extra threads for network I/O, but commands still
run one at a time.

**Is a single Redis command atomic? What about several?**
Each command is atomic. Several commands are not, even pipelined, unless you use `MULTI`/`EXEC`
(all run together, no rollback) or a Lua script (runs as one unit, and can read and decide in
between).

**`WATCH` or a Lua script?**
Both make "read, decide, write" safe. `WATCH` is optimistic: your code decides, and Redis cancels
the `EXEC` if the key changed meanwhile, so you retry. A Lua script runs the decision inside Redis,
so nothing can interfere and no retry is needed, but it can only use data in Redis and must be
short. Use `WATCH` when the decision needs data from outside Redis.

**How would you implement rate limiting with Redis?**
Simplest, a fixed window: `INCR rate:<ip>:<minute>`, set an expiry on the first hit, and refuse when
the count is over the limit. It allows a burst at the edge of two windows. A sliding window (a
sorted set of timestamps) or a token bucket (a Lua script) is smoother
([rate limiting methods](glossary.md#rate-limiting-methods)). It must live in Redis, not in each
instance's memory, so all instances share the count.

**Why not use AWS WAF for all rate limits?**
WAF sits in front of the app, so it is good at stopping floods per IP address, but it can't count
per account: it doesn't know which user a request is about. It is also not exact, and its lowest
limit is 10. So: rough limits per IP address in front of the app, exact limits per account in the
app, with the counts in Redis so that all instances share them.

**Why store sessions in Redis rather than a JWT in the browser or the database?**
Server-side sessions can be revoked at once (log out everywhere, password change), which a
self-contained JWT can't be until it expires. Redis is fast enough to check on every request, and a
TTL gives the sliding expiry for free. Losing them only logs users out.

**How do you log a user out on all devices?**
Keep a set per user with the ids (better: the hashes) of their sessions. Read the set, delete those
sessions, and take exactly those entries out of the set. Don't delete the whole set: a login at the
same moment would work without being in it.

**A session is deleted while another request still uses it. How do you keep it from coming back?**
Never write it back blindly. `EXPIRE` extends only a key that exists, and `SET` with `XX` changes
only a key that exists. A plain `SET` or `HSET` would create the session again.

**If the Redis holding the sessions crashes, is everyone logged out?**
It depends on the protection around it:

| Protection                                          | Who is logged out when a server dies                                                              |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| None: one Redis, no persistence (our local setup)   | Everyone                                                                                           |
| Persistence (snapshots or AOF)                      | After the restart, only sessions created or changed since the last save; with AOF every second, almost nobody |
| Replicas with failover                              | A replica takes over in seconds; only sessions written in the last milliseconds before the crash are lost |
| A cluster                                           | Only the users whose keys lived on the dead primary (say 1 in 10), and its replica takes over for them |
| Sessions stored durably, Redis only as a cache      | Nobody: the session is in the database, and Redis is rebuilt from it on the next request            |

In production you combine replicas with failover (and often AOF), so a crash costs almost nobody their
session.

**Sessions in Redis only, in the database, or both?**

| Option                        | Good                                    | Costs                                                                                     |
| ----------------------------- | --------------------------------------- | ----------------------------------------------------------------------------------------- |
| Redis only, with a replica    | Fast and simple; sliding expiry is one `EXPIRE` | A total Redis loss logs users out. The common default                              |
| Database only                 | One less moving part, durable           | A database query on every request, and a write on every request for sliding expiry      |
| Database, with Redis as cache | Durable and fast                        | Two places to keep in sync; "log out everywhere" must delete from both; sliding expiry means frequent database writes |

A popular middle way at large sites is short sessions in Redis plus a long-lived "remember me" token
in the database: if Redis loses a session, the server silently creates a new one from the durable
token. This project uses Redis only: losing a session costs a re-login, so a database layer would be
complexity for a risk we can accept.

**What happens when Redis runs out of memory?**
It depends on `maxmemory-policy`. With the default `noeviction`, writes fail with an error and reads
still work. With an LRU or LFU policy, Redis deletes keys to make room, chosen by sampling a few
random keys, which suits a cache but not sessions.

**RDB or AOF?**
RDB: compact snapshots and fast restarts, but you lose everything since the last snapshot. AOF: logs
every write and loses at most about a second (`appendfsync everysec`), but the files are bigger.
Often both. For pure caches and rate limits, neither.

**Pub/sub or streams?**
Pub/sub is fire-and-forget: only connected subscribers get the message, and nothing is stored.
Streams store messages and support consumer groups and acknowledgements, so a consumer (a member of
a group, usually one instance of a service) can be offline and catch up, and several groups can each
read every message.

**How do you build a distributed lock, and what is the catch?**
`SET lock:job <random token> NX PX 30000`: set only if absent, with an expiry so a crashed holder
doesn't block forever. Release it with a Lua script that deletes the key only if the token is still
yours. The catch: if the holder takes longer than the expiry (a slow job, a long garbage-collection
pause), two holders can run at once. Renew the lock while working (a lease), and make the job itself
idempotent.

**How does Redis Cluster decide where a key lives?**
`CRC16(key) mod 16384` gives the key's hash slot, and each primary owns a range of slots. Clients
keep the slot table and follow `MOVED` redirects when slots move. Multi-key commands need all keys
in one slot; hash tags (`{user:42}:a`, `{user:42}:b`) force that.

**Redis vs Memcached?**
Memcached is a multi-threaded string cache and nothing more. Redis has data types, an expiry per
key, persistence, replication, pub/sub and scripting. Redis is the default choice today unless you
only need a very large simple cache.

**Redis vs Kafka?**
Redis holds current state that you query by key, in memory. Kafka is a durable, ordered log of
events on disk that consumers can replay, for streaming between services. They do different jobs,
and many systems use both.

**What is a cache stampede and how do you avoid it?**
A popular cached key expires, and many requests miss it at once and all hit the database. Avoid it
with random jitter on TTLs, a lock so only one request rebuilds the value, or by refreshing popular
keys before they expire.

**Cache-aside: how does it work and what is the risk?**
Read: try Redis; on a miss, read the database and store the result with a TTL. Write: update the
database, then delete the cached key. The risk is stale data between the write and the delete, or
if the delete fails; the TTL limits how long that lasts.

**Can a Redis failover lose data?**
Yes. Replication is asynchronous, so writes the primary confirmed but had not yet sent to the
replica are lost when it dies. `WAIT` narrows that window but doesn't close it; the real answer is
keeping only losable data in Redis. During the switch itself, commands fail until the Redis clients
reconnect to the new primary.

**Why use ElastiCache instead of running Redis yourself?**
AWS handles patching, replicas with automatic failover across availability zones, backups and
monitoring, and keeps it inside the private network. You give up some control: configuration only
through parameter groups, and some commands (`CONFIG`, `SAVE`, ACL changes) are unavailable.

**ElastiCache or MemoryDB?**
ElastiCache is a cache: fast, but a failover can lose recent writes. MemoryDB also writes every
change to a log spread over several availability zones, so it's durable enough to be the main
database, at a higher cost and with slightly slower writes.

**What is Valkey, and why does it matter?**
A Linux Foundation fork of Redis 7.2, made in 2024 after Redis changed its licence. It speaks the
same protocol, so clients work unchanged, and cloud providers (AWS ElastiCache included) offer it
next to Redis.
