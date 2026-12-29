import { z } from 'zod';

/** What we store in Redis for one login. The two Cognito tokens in it never reach the browser. */
// Why check data that we wrote ourselves? Because a deploy can change its shape. Say a new version
// needs a field that older sessions don't have. They are still in Redis, so without this check the
// gateway would work with `undefined` where TypeScript promises a text. With it, such a session
// counts as missing, and the user logs in again.
//
// `z.object` ignores fields it doesn't know, and here we want that. During a deploy, the old and the
// new gateway run together for a moment. If the new one stores an extra field, the old one must
// still accept the session, or users would be logged out for no reason. Request bodies are different
// and stay strict: a stranger writes those, and could try to add `role: "admin"`.
export const sessionSchema = z.object({
  // Cognito's id for the user (`sub` in its tokens). It never changes, unlike an email address.
  userId: z.string().min(1),
  // Not `emailSchema`: that one cleans what a visitor types. This email comes from Cognito.
  email: z.string().min(1),
  givenName: z.string().min(1),
  familyName: z.string().min(1),
  // Cognito has only an `admin` group. Everyone else who can log in is a `user`.
  role: z.enum(['admin', 'user']),
  // The value that a write request must repeat in its `X-CSRF-Token` header. Another website can
  // make the browser send our cookies, but it can't read this value, so it can't send the header.
  csrfToken: z.string().min(1),
  // Cognito's tokens. The access token proves to our other services who the user is, and lives for an
  // hour. The refresh token gets a new one from Cognito.
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  // Both are needed to calculate how long the session may still live, see `session-lifetime.ts`.
  rememberMe: z.boolean(),
  // The time of the login, in milliseconds, as `Date.now()` returns it.
  createdAt: z.number().int(),
});

/** One login, as the rest of the gateway sees it. */
export type Session = z.infer<typeof sessionSchema>;
