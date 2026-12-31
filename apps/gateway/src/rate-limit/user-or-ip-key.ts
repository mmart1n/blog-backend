import type { Request } from 'express';
import { ipKeyGenerator } from 'express-rate-limit';

/** The key to count a request under: the user if someone is logged in, otherwise the IP address. */
export function userOrIpKey(req: Request): string | undefined {
  // In an office, many people can share one IP address. Counted by address, one busy person would use
  // up the limit of all the others.
  //
  // Only a session that we have really found counts. A made-up cookie has no user id, so nobody can
  // get a fresh limit by sending a new cookie with every request.
  if (req.sessionCheck?.status === 'active') {
    // `user:` is for people who look into Redis: `rl:default:user:3f1c...` says what was counted.
    return `user:${req.sessionCheck.session.userId}`;
  }

  // Express has no address if the visitor closed the connection in the meantime. `undefined` tells the
  // limiter "nothing to count by", and it lets the request through. That is fine, because nobody is
  // waiting for the answer. An empty text would put all such requests under one shared count.
  if (req.ip === undefined) {
    return undefined;
  }

  // An IPv4 address stays as it is. For IPv6, all addresses of one block get the same key:
  //
  //   the visitor's address:  2001:db8:1:2ff::5
  //   the key:                2001:db8:1:200::/56
  //
  // One home connection usually gets a whole block of IPv6 addresses. With `req.ip` alone, someone
  // could take a new address for every request and never reach the limit.
  return ipKeyGenerator(req.ip);
}
