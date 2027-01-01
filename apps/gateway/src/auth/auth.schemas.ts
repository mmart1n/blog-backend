import { z } from 'zod';
import { validationText } from '@blog/http';
import { emailSchema } from './email.schema.ts';

// Never write an error text directly into a rule below: it would be English for everyone, also for
// someone who reads the site in Bulgarian. `validationText` names a text that we have in both
// languages. A rule without it gets zod's own text, which is translated too.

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
  .min(8, validationText('password.tooShort'))
  // The longest password that Cognito accepts.
  .max(256)
  // One `.regex` per rule, not one big one: zod then lists every broken rule in one answer, so the
  // user can fix all of them at once.
  .regex(/[A-Z]/, validationText('password.uppercase'))
  .regex(/[a-z]/, validationText('password.lowercase'))
  .regex(/[0-9]/, validationText('password.digit'))
  // The symbols that Cognito counts as symbols. "Anything that is not a letter or a digit" would be
  // shorter, but it also accepts an emoji, and Cognito may not.
  .regex(
    /[\^$*.[\]{}()?"!@#%&/\\,><':;|_~`+=-]/,
    validationText('password.symbol'),
  )
  // No space at the start or at the end. `\S` is any character except a space, so the first and
  // the last character must be one. Spaces in the middle are fine.
  // The outer `(...)?` lets an empty password pass this rule. The other rules refuse it anyway, and
  // "remove the spaces" would make no sense to someone who typed nothing.
  .regex(/^(\S(.*\S)?)?$/s, validationText('password.outerSpaces'));

/** A first or last name, cleaned: ` Ann ` comes out as `Ann`. */
const nameSchema = z
  .string()
  // Before `.min(1)`. The other way round, three spaces would count as three characters and pass.
  .trim()
  .min(1, validationText('required'))
  .max(50)
  // No control characters, such as line breaks. The names will appear in emails and on the page,
  // where a line break could fake a second line. All letters are fine: `José`, `Анна-Мария`.
  .regex(/^\P{Cc}*$/u, validationText('name.controlCharacters'));

/** The six-digit code from the email. */
const confirmationCodeSchema = z
  .string()
  // People often copy a space along with the code.
  .trim()
  // A text, not a number: as a number, the code `012345` would become `12345`.
  .regex(/^\d{6}$/, validationText('confirmationCode.format'));

// The bodies of the requests. `strictObject` refuses fields that are not listed. Without it,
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

/** `POST /api/v1/auth/login` */
export const loginSchema = z.strictObject({
  email: emailSchema,
  // Not `passwordSchema`: its rules are for choosing a new password. Here only Cognito decides
  // whether the password is right. If we made the rules stricter one day, users with an older
  // password could no longer log in. The limit of 256 only stops huge texts: no password is longer.
  password: z.string().min(1, validationText('required')).max(256),
  // The "remember me" checkbox. Required, so the Angular app always says what the user chose, and we
  // never have to guess how long the session should live.
  rememberMe: z.boolean(),
});

export type LoginInput = z.output<typeof loginSchema>;

/** The answer of a login: the user, as the browser may see them. */
// Not a check: we build this answer ourselves (`toUserInfo` in `auth.service.ts`). It is a schema and
// not only a type, because `openapi.json` will be generated from our schemas, and the Angular app
// reads there what it gets.
export const userInfoSchema = z.object({
  // Inside `user` and not at the top level, so we can add something next to it later without mixing
  // it with the user's fields.
  user: z.object({
    // Cognito's id for the user. In the session it is called `userId`.
    id: z.string().min(1),
    email: z.string().min(1),
    givenName: z.string().min(1),
    familyName: z.string().min(1),
    // Only for what the page shows, such as an "Edit" button. The server checks the role of the
    // session again on every request, because anyone can change what their browser shows.
    role: z.enum(['admin', 'user']),
  }),
});

export type UserInfoOutput = z.output<typeof userInfoSchema>;

/** The answer of `GET /api/v1/auth/user-info`: the same user as after a login, or `null`. */
// A schema of its own, because a login always has a user. With `null` in the schema above, Angular
// would have to check for it after every login too.
export const currentUserSchema = z.object({
  user: userInfoSchema.shape.user.nullable(),
});

export type CurrentUserOutput = z.output<typeof currentUserSchema>;
