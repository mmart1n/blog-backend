import { createHmac } from 'node:crypto';

interface SecretHashInput {
  /** What the call sends as `Username`. For register, confirm and resend, that is the email. */
  username: string;
  clientId: string;
  clientSecret: string;
}

/** The `SECRET_HASH` for one call to Cognito: proof that the call comes from our gateway. */
// One object instead of three arguments: all three are texts, so if two of them were swapped,
// TypeScript would not notice.
export function createSecretHash({
  username,
  clientId,
  clientSecret,
}: SecretHashInput): string {
  // An HMAC is a hash that only someone with the secret key can make. Cognito knows the client
  // secret too, makes the same hash and compares the two. So the secret itself is never sent.
  return (
    createHmac('sha256', clientSecret)
      // The username first, then the client id, with nothing in between, as Cognito does it. The
      // other way round also gives a hash that looks fine, but the real Cognito refuses it. Our
      // local one (Floci) accepts any hash on register and confirm, so only the unit test would
      // find that mistake.
      .update(username + clientId)
      // Finishes the calculation and returns the result. The result is 32 raw bytes, which can't be
      // sent as text in a JSON request. `base64` writes them with letters, digits, `+`, `/` and `=`,
      // for example `b5JEY1oR...DHQX0=`. Cognito expects exactly this format: `hex` would give the
      // same bytes in another spelling, and Cognito would refuse it.
      .digest('base64')
  );
}
