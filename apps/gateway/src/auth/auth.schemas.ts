import { z } from 'zod';
import { emailSchema } from './email.schema.ts';

// None of the rules below has an error text of its own, on purpose. zod's texts come in English or
// Bulgarian, depending on the request. A text written here would always be English.

/** A new password. The same rules as in the user pool (docker/floci/ready.d/01-cognito.sh). */
// Why check them here, when Cognito checks them too? Because Cognito's answer gives away who is
// registered. Say Bob sends the password `weak` with Ann's email:
// - Ann has no account: Cognito says "weak password".
// - Ann has an account: Cognito says "user already exists".
// With the check here, a weak password never reaches Cognito, and Bob gets the same 400 both times.
//
// The rules must never be looser than Cognito's. Otherwise a password could pass here and be
// refused there, and the difference would show again.
const passwordSchema = z
  .string()
  // No `.trim()`: it would change the password without telling the user. The last rule below
  // refuses spaces at the ends instead.
  .min(8)
  // The longest password that Cognito accepts.
  .max(256)
  // One `.regex` per rule, not one big one: zod then lists every broken rule in one answer, so the
  // user can fix all of them at once.
  .regex(/[A-Z]/)
  .regex(/[a-z]/)
  .regex(/[0-9]/)
  // The symbols that Cognito counts as symbols. "Anything that is not a letter or a digit" would be
  // shorter, but it also accepts an emoji, and Cognito may not.
  .regex(/[\^$*.[\]{}()?"!@#%&/\\,><':;|_~`+=-]/)
  // No space at the start or at the end. `\S` is any character except a space, so the first and
  // the last character must be one. Spaces in the middle are fine.
  .regex(/^\S(.*\S)?$/s);

/** A first or last name, cleaned: ` Ann ` comes out as `Ann`. */
const nameSchema = z
  .string()
  // Before `.min(1)`. The other way round, three spaces would count as three characters and pass.
  .trim()
  .min(1)
  .max(50)
  // No control characters, such as line breaks. The names will appear in emails and on the page,
  // where a line break could fake a second line. All letters are fine: `José`, `Анна-Мария`.
  .regex(/^\P{Cc}*$/u);

/** The six-digit code from the email. */
const confirmationCodeSchema = z
  .string()
  // People often copy a space along with the code.
  .trim()
  // A text, not a number: as a number, the code `012345` would become `12345`.
  .regex(/^\d{6}$/);

// The bodies of the three requests. `strictObject` refuses fields that are not listed. Without it,
// someone could add `"role": "admin"` to their registration, and one careless line of ours later
// could pass it on (mass assignment).
//
// The types are read from the schemas, so the two can never disagree. `z.output` is the type after
// parsing, with the cleaned values.

/** `POST /api/v1/auth/register` */
export const registerSchema = z.strictObject({
  // The rate limiter finds the email by this name and checks it with the same schema.
  email: emailSchema,
  password: passwordSchema,
  givenName: nameSchema,
  familyName: nameSchema,
});

export type RegisterInput = z.output<typeof registerSchema>;

/** `POST /api/v1/auth/confirm` */
export const confirmSchema = z.strictObject({
  email: emailSchema,
  // Not just `code`: the logger hides `confirmationCode`, but it can't hide every `code`, because
  // errors have one too (`ECONNREFUSED`).
  confirmationCode: confirmationCodeSchema,
});

export type ConfirmInput = z.output<typeof confirmSchema>;

/** `POST /api/v1/auth/resend-code` */
export const resendCodeSchema = z.strictObject({
  email: emailSchema,
});

export type ResendCodeInput = z.output<typeof resendCodeSchema>;
