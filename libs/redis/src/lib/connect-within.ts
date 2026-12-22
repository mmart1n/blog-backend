import { setTimeout as sleep } from 'node:timers/promises';
import type { RedisClient } from './redis-client.ts';

/**
 * Connects the client, but waits at most `waitMs`. Resolves `true` when connected in time,
 * `false` when not (yet).
 *
 * `client.connect()` alone can't be awaited at startup: it keeps retrying until Redis answers,
 * which during an outage is never, so the service would never start. With this, a service waits
 * briefly, then starts anyway with a warning, and Redis is missing only for what needs it (rate
 * limits, sessions), not for the whole site. Either way the client keeps trying in the
 * background and connects by itself once Redis is there.
 */
export async function connectWithin(
  client: RedisClient,
  waitMs: number,
): Promise<boolean> {
  const connected = client.connect().then(
    () => true,
    // `connect()` rejects only when the client is closed meanwhile, for example Ctrl+C during
    // the wait. Without this, that rejection would be unhandled and end in the crash handlers.
    () => false,
  );
  // The promise form of `setTimeout`: resolves with `false` after `waitMs`. `ref: false` tells
  // Node not to stay alive for this timer, so when Redis connects after 10 ms, the leftover
  // timer can't hold up a quick stop of the process.
  const gaveUp = sleep(waitMs, false, { ref: false });
  // Whichever settles first wins.
  return Promise.race([connected, gaveUp]);
}
