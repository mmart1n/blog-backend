# 0025: Local Cognito

Status: accepted

## Context
M5 builds login on Cognito. Locally, Floci plays Cognito (ADR 0003), but it starts empty: no user pool, no app client, no users. Three things were open:
- Who creates the user pool, for `npm run dev` and for the tests, and how does the gateway learn its ids? Real AWS invents new ones for each pool.
- How does the sign-up code reach a person locally? ADR 0003 left this untested.
- Do registered users survive a restart? By default, Floci keeps everything in memory.

## Decision
- **A start script creates the user pool:** `docker/floci/ready.d/01-cognito.sh`. Floci runs it at every start. It does nothing if the pool exists, and deletes a half-made pool if a step fails.
- **The ids are fixed.** Tags that only Floci understands (`floci:override-*`) let us choose the pool id, client id and client secret, so they can stand in `.env.example`. They are worth nothing outside this machine.
- **The settings that matter for security:**
  - The app client has a secret, so knowing the client id is not enough to try passwords at Cognito directly, around our rate limits.
  - Passwords need 8 characters, with an uppercase letter, a lowercase letter, a digit and a symbol.
  - Access tokens live 60 minutes, refresh tokens 365 days (the longest a session can last).
  - A wrong password and an unknown email give the same login error.
- **The first admin comes from the script,** because nobody can become admin through the website.
- **Emails go to Mailpit,** a fake mailbox at `http://localhost:8025`. The sign-up and reset codes arrive there.
- **Floci writes its data to a Docker volume,** so users survive a restart.
- **The integration tests use the same image and the same script,** in a container of their own, in memory. `local-cognito.integration.spec.ts` checks the Cognito behaviour that our auth code relies on.

## What we found
The gateway has to deal with these itself. The first three have a test marked "(gap)":

| Floci's behaviour | What the gateway must do |
|---|---|
| An unconfirmed account answers `UserNotConfirmedException`, even with a wrong password. This reveals that the email is registered | Not pass the difference on |
| Forgot password answers `UserNotFoundException` for an unknown email | Give the same answer for every email |
| After a password change, the user's other logins keep working | End the user's other sessions |
| A wrong client secret gives the same error name as a wrong password | Not mistake a wrong configuration for a user's typo |

We don't know if real Cognito also behaves like the first row: the AWS documentation doesn't say. The gateway will be safe either way, and M16 checks it on real AWS.

## Consequences
- `npm run infra:up` gives a working login, with an admin, in a few seconds and without an AWS account.
- The Floci image is now the `-compat` one, which contains the AWS CLI that the script needs. It is about 1 GB, and never runs in production.
- **The settings exist twice:** in this script, and in Terraform from M16. A change in one must be made in the other.
- A change in the script, or of the admin or client secret in `.env`, has no effect on a pool that exists. Delete the volume to start again (commands at the top of `compose.yaml`).
- Cognito and Postgres keep their data in two volumes. From M6, when profiles are in Postgres, wiping only one of them leaves users without a profile, or profiles without a user. M6 has to look at this.

## Alternatives considered
- **Terraform against Floci:** one definition for local and AWS. The better choice once Terraform exists, but it lives in another repo and is deferred to M16.
- **Create the pool in the gateway at startup:** the gateway would need admin rights in Cognito, only for local use.
- **An npm script that the developer runs once:** easy to forget, and the tests would need their own way.
- **A real Cognito pool for development:** exact behaviour, but every contributor would need an AWS account, and the tests would need the internet.
- **Another container that runs the AWS CLI and exits:** keeps the smaller Floci image, but adds a service, and every start would have to wait for it.
