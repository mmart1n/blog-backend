import { ErrorCode } from '@blog/contracts';
import { ServiceUnavailableError } from '@blog/http';
import type { Logger } from '@blog/observability';
import type { RedisClient } from '@blog/redis';
import type { SessionEncryption } from './session-encryption.ts';
import { createRandomValue, hashSessionId } from './session-id.ts';
import {
  ABSOLUTE_SESSION_DURATION_S,
  calculateSessionTtlSeconds,
} from './session-lifetime.ts';
import { sessionSchema, type Session } from './session.schema.ts';

// Everything about sessions that is stored in Redis. There are two kinds of keys:
//
//   session:<hash of the session id>   one login: the encrypted session. Redis deletes it when its
//                                      time is over.
//   user-sessions:<user id>            the hashes of all logins of one user, for example phone and
//                                      laptop. With it, "log out everywhere" finds all sessions of a
//                                      user by the user id.
//
// Why is the second one needed? The key of a session doesn't say whose it is, and its content is
// encrypted. Without the set, we would have to read and decrypt the sessions of all users to find
// Ann's.

/** The key of one session. */
// Takes the hash and not the session id, because the hashes in a user's set must also become keys.
function createSessionKey(sessionHash: string): string {
  return 'session:' + sessionHash;
}

/** The key of the set with all session hashes of one user. */
// `sub` is Cognito's name for the user id.
function createUserSessionKey(sub: string): string {
  return 'user-sessions:' + sub;
}

/** Creates, finds, extends and ends sessions in Redis. Create it once, at startup. */
export function createSessionStore({
  redis,
  encryption,
  logger,
}: {
  redis: RedisClient;
  encryption: SessionEncryption;
  logger: Logger;
}) {
  /** Runs a call to Redis. If it fails, the error becomes our 503. */
  async function callRedis<T>(work: () => Promise<T>): Promise<T> {
    try {
      // `await` is important here. Without it, this function would be finished before Redis answers,
      // and the `catch` would never see the error.
      return await work();
    } catch (err) {
      // Without this, the user would get a 500, which means "a bug on our side". `cause` keeps the
      // real reason for the log.
      throw new ServiceUnavailableError(ErrorCode.AUTH_UNAVAILABLE, {
        cause: err,
      });
    }
  }

  /** Turns the stored text back into a session, or returns `undefined` if that is not possible. */
  function readSession(
    encrypted: string,
    sessionHash: string,
  ): Session | undefined {
    // Each of these three lines can fail:
    // - `decrypt`: the value was changed, or we have a new encryption key.
    // - `JSON.parse`: the text is not JSON.
    // - `parse`: a field is missing, because an older version of the gateway stored the session.
    // It is the same for the user each time: we can't use this session, so they must log in again.
    try {
      const storeObject = encryption.decrypt(encrypted, sessionHash);
      const session = JSON.parse(storeObject);
      return sessionSchema.parse(session);
    } catch {
      // The error is left out of the log on purpose. The message of a `JSON.parse` error contains the
      // start of the text, and that could be a part of a token.
      logger.warn('Stored session could not be read, treating it as missing');
      return;
    }
  }

  /** The session with this id, or `undefined` if there is none. */
  async function find(sessionId: string): Promise<Session | undefined> {
    const sessionHash = hashSessionId(sessionId);
    const sessionKey = createSessionKey(sessionHash);

    // If Redis is down, we don't know whether the user is logged in, so this must fail with a 503. As
    // `undefined`, it would mean "not logged in", and a short outage would log out everyone who is on
    // the site. That is why there is no `try` around this call: the 503 from `callRedis` must go
    // through to the caller.
    const encryptedValue = await callRedis(() => redis.get(sessionKey));
    if (encryptedValue === null) {
      return;
    }

    return readSession(encryptedValue, sessionHash);
  }

  /** Starts the idle time again. `false` if the session no longer exists. */
  // Separate from `find`, because the CSRF value must be checked in between, and it is inside the
  // session. If `find` did both, a request with a wrong value would keep the session alive.
  async function touch(sessionId: string, session: Session): Promise<boolean> {
    const sessionHash = hashSessionId(sessionId);
    const sessionKey = createSessionKey(sessionHash);

    const sessionTtlSeconds = calculateSessionTtlSeconds(
      session.createdAt,
      session.rememberMe,
    );

    // `EXPIRE` only changes the time of a key that exists. That matters if Ann logs out in one tab
    // while a request from another tab is still running: `find` has read the session, then it was
    // deleted, and now we are here. With `SET`, we would store it again, and Ann would be logged in
    // although she has just logged out.
    const sessionExists = await callRedis(() =>
      redis.expire(sessionKey, sessionTtlSeconds),
    );

    // Redis answers 1 if the key exists, and 0 if not. A missing key is a normal answer and not an
    // error, so `callRedis` doesn't throw.
    //
    // A special case: in the last second of the 365 days, `sessionTtlSeconds` is 0. Redis then deletes
    // the session and still answers 1. That is fine: this request was still in time, and the next one
    // finds no session.
    return sessionExists === 1;
  }

  /** Stores a new session. The two values it returns go into the cookies. */
  // `csrfToken` and `createdAt` are not in the input: they are always made here, new for each login.
  async function create(
    input: Omit<Session, 'csrfToken' | 'createdAt'>,
  ): Promise<{
    sessionId: string;
    csrfToken: string;
  }> {
    const userSessionsKey = createUserSessionKey(input.userId);

    // Part 1: clean the user's set, in four steps. When a session expires, Redis deletes its key, but
    // not its hash in the set, because Redis doesn't know that the two belong together. Without the
    // cleaning, the set of someone who logs in every day would get longer and longer.

    // Step 1: read the set. `SMEMBERS` ("set members") returns everything in it, here the hashes of all
    // the user's logins, for example ['a', 'b', 'c']. If there is no set yet, it returns [].
    const allUserHashes = await callRedis(() =>
      redis.sMembers(userSessionsKey),
    );

    // Step 2: ask Redis for each hash whether its session still exists. `EXISTS` answers 1 for yes and
    // 0 for no. `Promise.all` sends all the questions together, so we wait only once. The answers have
    // the same order as the hashes, for example [1, 0, 1].
    const answers = await callRedis(() =>
      Promise.all(
        allUserHashes.map((hash) => redis.exists(createSessionKey(hash))),
      ),
    );

    // Step 3: keep only the hashes with the answer 0. In the example, that is ['b']. `a` and `c` are
    // the user's other devices, and they stay in the set.
    const deadHashes = allUserHashes.filter((_, index) => answers[index] === 0);

    // Step 4: remove them. `SREM` ("set remove") takes the given members out of the set.
    //
    // Redis refuses `SREM` with an empty list. Without the `if`, the first login of every user would
    // fail, because there is nothing to remove yet.
    if (deadHashes.length > 0) {
      await callRedis(() => redis.sRem(userSessionsKey, deadHashes));
    }

    // Part 2: make the new session and store it.

    // Always a new id, never one that the browser sent. Otherwise an attacker could give Ann a session
    // id that they know, wait until she logs in, and then use it too (session fixation).
    const sessionId = createRandomValue();
    const sessionHash = hashSessionId(sessionId);
    const csrfToken = createRandomValue();

    const session: Session = {
      ...input,
      csrfToken,
      createdAt: Date.now(),
    };

    // The hash is the context, so this value can only be decrypted as this session.
    const encrypted = encryption.encrypt(JSON.stringify(session), sessionHash);

    const ttlSeconds = calculateSessionTtlSeconds(
      session.createdAt,
      session.rememberMe,
    );

    // `MULTI` sends the three commands as one block, and Redis runs no other command in between. If
    // they were sent one by one, the gateway could crash after `sAdd`. The set would then have no
    // expiry, and if the user never came back, it would stay in Redis forever.
    //
    // The block also makes the order unimportant. Sent one by one, with `sAdd` first, another login of
    // the same user could clean the set just before the session is stored. It would remove the new
    // hash as dead, and "log out everywhere" would miss this session.
    await callRedis(() =>
      redis
        .multi()
        // `EX` is the expiry in seconds, set together with the value. So there is never a session
        // without an expiry.
        .set(createSessionKey(sessionHash), encrypted, {
          expiration: { type: 'EX', value: ttlSeconds },
        })
        // `SADD` ("set add") puts the hash into the user's set, next to those of the other devices. At
        // the user's first login there is no set yet, and Redis creates it.
        .sAdd(userSessionsKey, sessionHash)
        // The set gets an expiry too, or it would stay forever if the user never comes back. 365 days,
        // because no session lives longer. With less, the set could be gone before a session is.
        .expire(userSessionsKey, ABSOLUTE_SESSION_DURATION_S)
        // Until here, nothing was sent: the lines above only collect the commands. `exec` sends them
        // and waits for the answers. If one of the commands fails, `exec` throws, and `callRedis` turns
        // that into our 503.
        //
        // Redis does not undo the other commands then. So if only `sAdd` failed, there would be a
        // session that is not in the user's set. Nobody can use it: `create` throws before it returns
        // the id, so the id never gets into a cookie. Redis deletes the session when its time is
        // over (24h or 30 days, depending on remember me).
        .exec(),
    );

    // The id and not the hash: the browser needs the id. This is the only moment when we have it,
    // because Redis knows only the hash.
    return { sessionId, csrfToken };
  }

  /** Ends one login and returns its session, or `undefined` if there was none that we can read. */
  // Two things must go: the session, and its hash in the user's set. For the set we need the user id,
  // but at a logout we only have the session id. The user id is inside the session.
  async function deleteSession(
    sessionId: string,
  ): Promise<Session | undefined> {
    const sessionHash = hashSessionId(sessionId);
    const sessionKey = createSessionKey(sessionHash);

    // `GETDEL` returns the value and deletes the key in one step. From here on, the user is logged
    // out, whatever happens below.
    const encrypted = await callRedis(() => redis.getDel(sessionKey));

    // Already gone: expired, or logged out in another tab. The user wanted to be logged out and is,
    // so this is not an error.
    if (encrypted === null) {
      return;
    }

    const session = readSession(encrypted, sessionHash);

    // We can't read it, so we don't know whose set the hash is in, and it stays there for now. That
    // does no harm, because it points to nothing. It goes away at the user's next login, when `create`
    // cleans the set. If the user never logs in again, Redis deletes the whole set 365 days after
    // their last login.
    if (session === undefined) {
      return;
    }

    try {
      // Take the hash out of the user's set. The user's other devices stay in it. This is only tidying
      // up: the user is already logged out here.
      await callRedis(() =>
        redis.sRem(createUserSessionKey(session.userId), sessionHash),
      );
    } catch (error: unknown) {
      // Redis failed just after it deleted the session. We go on, because the refresh token must still
      // be cancelled at Cognito, and `session` below is our last copy of it. If we threw our 503 here,
      // the user would try again, but the second logout would find no session and so no token.
      //
      // The hash stays in the set. That does no harm, because it points to nothing, and the user's
      // next login removes it.
      logger.warn(
        { err: error },
        'Session hash could not be removed at logout',
      );
    }

    // The logout needs the refresh token in it, to cancel it at Cognito.
    return session;
  }

  /** Ends all logins of a user, on every device. */
  async function deleteAllForUser(userId: string): Promise<void> {
    const userSessionKey = createUserSessionKey(userId);

    // The hashes of all the user's logins. If there are none, we stop: `DEL` and `SREM` both refuse an
    // empty list.
    const hashes = await callRedis(() => redis.sMembers(userSessionKey));
    if (hashes.length === 0) {
      return;
    }

    // Both in one block, so that a crash in between can't leave half of the work.
    await callRedis(() =>
      redis
        .multi()
        // `DEL` needs the keys (`session:4f2a...`), not the hashes (`4f2a...`). With the hashes, it
        // would find nothing and delete nothing, without any error, and every device would stay logged
        // in.
        .del(hashes.map((hash) => createSessionKey(hash)))
        // Takes out only the hashes that we have read above, instead of deleting the whole set. Say Ann
        // logs in on a new device just after we have read the set. Her new hash is in the set now, but
        // not in our list. If we deleted the whole set, that session would still work, but the next
        // "log out everywhere" could not find it. Redis deletes the set by itself when it is empty.
        .sRem(userSessionKey, hashes)
        .exec(),
    );
  }

  // `delete` is a reserved word in JavaScript, so no function can have that name, but a property can.
  return { create, find, touch, delete: deleteSession, deleteAllForUser };
}

/** What `createSessionStore` returns. */
export type SessionStore = ReturnType<typeof createSessionStore>;
