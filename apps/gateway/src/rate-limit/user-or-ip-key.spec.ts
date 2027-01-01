import type { Request } from 'express';
import { ErrorCode } from '@blog/contracts';
import { ServiceUnavailableError } from '@blog/http';
import type { SessionCheck } from '../session/load-session.ts';
import { userOrIpKey } from './user-or-ip-key.ts';

const IP = '203.0.113.7';

const ACTIVE: SessionCheck = {
  status: 'active',
  sessionId: 'session-id-1',
  session: {
    userId: 'user-1',
    email: 'ann@example.com',
    givenName: 'Ann',
    familyName: 'Lee',
    role: 'user',
    csrfToken: 'csrf-1',
    accessToken: 'access-token-1',
    refreshToken: 'refresh-token-1',
    rememberMe: true,
    createdAt: 1_800_000_000_000,
  },
};

/** A request with only the two fields that `userOrIpKey` reads. */
function buildRequest(ip: string | undefined, sessionCheck?: SessionCheck) {
  return { ip, sessionCheck } as Request;
}

describe('userOrIpKey', () => {
  it('counts a logged-in user by their id, wherever they are', () => {
    const home = userOrIpKey(buildRequest(IP, ACTIVE));
    const office = userOrIpKey(buildRequest('198.51.100.4', ACTIVE));

    expect(home).toBe('user:user-1');
    expect(office).toBe('user:user-1');
  });

  it.each<{ name: string; sessionCheck: SessionCheck | undefined }>([
    { name: 'an anonymous visitor', sessionCheck: { status: 'anonymous' } },
    // The id in the cookie must not become the key. Someone could make up a new one for every
    // request and would never reach the limit.
    {
      name: 'a broken session',
      sessionCheck: { status: 'broken', sessionId: 'made-up' },
    },
    {
      name: 'an unknown session',
      sessionCheck: {
        status: 'unknown',
        error: new ServiceUnavailableError(ErrorCode.AUTH_UNAVAILABLE),
      },
    },
    { name: 'a request that was not checked', sessionCheck: undefined },
  ])('counts $name by IP address', ({ sessionCheck }) => {
    expect(userOrIpKey(buildRequest(IP, sessionCheck))).toBe(IP);
  });

  it('gives all IPv6 addresses of one block the same key', () => {
    const first = userOrIpKey(buildRequest('2001:db8:1:2ff::5'));
    const second = userOrIpKey(buildRequest('2001:db8:1:2aa::9'));
    const neighbour = userOrIpKey(buildRequest('2001:db8:1:300::5'));

    // One home connection has the whole block, so it must share one count.
    expect(first).toBe('2001:db8:1:200::/56');
    expect(second).toBe(first);
    // The next block belongs to someone else.
    expect(neighbour).not.toBe(first);
  });

  it('has no key without an IP address', () => {
    // The visitor closed the connection. An empty text would be a key that all of them share.
    expect(userOrIpKey(buildRequest(undefined))).toBeUndefined();
  });
});
