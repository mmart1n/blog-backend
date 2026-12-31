import { z } from 'zod';
import type { Session } from '../session/session.schema.ts';

// After a login, Cognito sends an ID token: a text that says who the user is. It is a JWT (JSON Web
// Token), which has three parts with a dot between them: `header.payload.signature`. The payload is
// JSON, and its fields are called claims.

/** The claims that we need. */
// `z.object` ignores the other claims (`iss`, `exp` and more). A strict schema would refuse every
// login because of them.
const idTokenClaimsSchema = z.object({
  // Short for "subject": Cognito's id for the user.
  sub: z.string().min(1),
  email: z.string().min(1),
  given_name: z.string().min(1),
  family_name: z.string().min(1),
  // Optional, because Cognito leaves this claim out if the user is in no group. That is the normal
  // case: only the admin is in one.
  'cognito:groups': z.array(z.string()).optional(),
});

/** Reads the user out of Cognito's ID token. Throws if a claim is missing. */
// This does NOT check the signature, so it does not prove that the token is real. Only use it for a
// token that came straight from Cognito, in the answer to our own call. Nobody else could have
// changed that one.
//
// What would go wrong with a token from a request? Anyone can write a payload with
// `"cognito:groups": ["admin"]`, and we would believe it. Such a token needs the signature check
// first.
export function readIdToken(
  idToken: string,
): Pick<Session, 'userId' | 'email' | 'givenName' | 'familyName' | 'role'> {
  const payload = idToken.split('.').at(1) ?? '';

  // `base64url` is base64 with `-` and `_` instead of `+` and `/`, so it is safe in a URL. It is only
  // a way to write the text, not encryption: anyone who has the token can read it.
  const json = Buffer.from(payload, 'base64url').toString('utf8');
  const claims = idTokenClaimsSchema.parse(JSON.parse(json));

  return {
    userId: claims.sub,
    email: claims.email,
    givenName: claims.given_name,
    familyName: claims.family_name,
    role: claims['cognito:groups']?.includes('admin') ? 'admin' : 'user',
  };
}
