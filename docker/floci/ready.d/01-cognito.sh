#!/bin/sh
# Creates the local Cognito user pool, with an admin in it.
#
# Floci (our local AWS) starts with an empty Cognito: no user pool, no app client, no users. Floci
# runs every script in `/etc/floci/init/ready.d` at each start, once its APIs answer. Compose and the
# integration tests both mount this folder there, so the tests run against the same user pool as
# `npm run dev`.
#
# On real AWS this script is never used: Terraform creates the user pool there (M16). A setting
# changed here must be changed there too.
#
# The values come from `.env`, through compose. The `aws` command exists only in Floci's `-compat`
# image, where it already points at Floci itself, so nothing here can reach a real AWS account.

# -e: stop at the first command that fails. Floci then shuts down with the error in its log
#     (`docker compose logs floci`), instead of running on with half a user pool.
# -u: a variable that is not set is an error, not an empty text.
set -eu

# In compose, Floci keeps its data in a Docker volume, so the pool and its users survive a restart.
# Then there is nothing to do here, and creating the pool again would fail.
#
# This also means that a change in this script, or of the admin or the client secret in `.env`, has
# no effect on a pool that already exists. To start again with an empty Cognito, delete the volume
# (`docker compose down --volumes`, which also deletes the Postgres data).
if aws cognito-idp describe-user-pool --user-pool-id "$COGNITO_USER_POOL_ID" >/dev/null 2>&1; then
  echo "Cognito: user pool $COGNITO_USER_POOL_ID already exists"
  exit 0
fi

# The user pool: the directory of users.
#
# --username-attributes email       People log in with their email. Cognito still gives every user an
#                                   id of its own (`sub`), which never changes.
# --auto-verified-attributes email  On sign-up, email a code that proves the address is theirs.
# --policies                        At least 8 characters, with an uppercase letter, a lowercase
#                                   letter, a digit and a symbol. `Password1!` passes.
# --user-pool-tags                  Real AWS invents the pool id, the client id and the secret. With
#                                   these tags, which only Floci understands, we choose them.
#                                   Otherwise every new pool would have other values, and `.env`
#                                   would be wrong. `use-name`: the client's name is also its id.
aws cognito-idp create-user-pool \
  --pool-name blog-local \
  --username-attributes email \
  --auto-verified-attributes email \
  --policies '{
    "PasswordPolicy": {
      "MinimumLength": 8,
      "RequireUppercase": true,
      "RequireLowercase": true,
      "RequireNumbers": true,
      "RequireSymbols": true
    }
  }' \
  --user-pool-tags "{
    \"floci:override-id\": \"$COGNITO_USER_POOL_ID\",
    \"floci:override-cognito-client-id\": \"use-name\",
    \"floci:override-cognito-client-secret\": \"$COGNITO_CLIENT_SECRET\"
  }" \
  >/dev/null

# From here on, if a command fails, delete the half-made pool before stopping. For example, the
# admin's password in `.env` breaks the rules above. Without this, the pool would stay in the volume,
# and the next start would see it, say "already exists" and go on without an admin.
trap 'aws cognito-idp delete-user-pool --user-pool-id "$COGNITO_USER_POOL_ID"' EXIT

# The app client: the entry that allows our gateway to use this pool.
#
# --generate-secret                 The gateway must prove itself with a secret (`SECRET_HASH`).
#                                   Without it, anyone who knows the client id could guess passwords
#                                   at Cognito directly, around our rate limits.
# --explicit-auth-flows             The only ways to get tokens: email and password, or a refresh
#                                   token.
# --prevent-user-existence-errors   The same login error for "no such user" and "wrong password", so
#                                   nobody can find out who has an account.
# --enable-token-revocation         Lets logout cancel a refresh token.
# --...-token-validity              The access token can't be cancelled everywhere, so it lives only
#                                   60 minutes. The refresh token lives 365 days, which is also the
#                                   longest a session can last.
aws cognito-idp create-user-pool-client \
  --user-pool-id "$COGNITO_USER_POOL_ID" \
  --client-name "$COGNITO_CLIENT_ID" \
  --generate-secret \
  --explicit-auth-flows ALLOW_USER_PASSWORD_AUTH ALLOW_REFRESH_TOKEN_AUTH \
  --prevent-user-existence-errors ENABLED \
  --enable-token-revocation \
  --access-token-validity 60 \
  --id-token-validity 60 \
  --refresh-token-validity 365 \
  --token-validity-units AccessToken=minutes,IdToken=minutes,RefreshToken=days \
  >/dev/null

# Users in this group are admins: Cognito writes the group into their tokens (`cognito:groups`).
# There is no "user" group. Everyone who can log in is a user.
aws cognito-idp create-group \
  --user-pool-id "$COGNITO_USER_POOL_ID" \
  --group-name admin \
  >/dev/null

# The local admin. Nobody can become admin through the website, so the first one is created here.
# `email_verified=true` and `SUPPRESS`: the address counts as confirmed, and no invitation is sent.
aws cognito-idp admin-create-user \
  --user-pool-id "$COGNITO_USER_POOL_ID" \
  --username "$LOCAL_ADMIN_EMAIL" \
  --user-attributes \
  Name=email,Value="$LOCAL_ADMIN_EMAIL" \
  Name=email_verified,Value=true \
  Name=given_name,Value=Local \
  Name=family_name,Value=Admin \
  --message-action SUPPRESS \
  >/dev/null

# A user created by an admin gets a temporary password and must change it at the first login.
# `--permanent` skips that, so the login works right away.
aws cognito-idp admin-set-user-password \
  --user-pool-id "$COGNITO_USER_POOL_ID" \
  --username "$LOCAL_ADMIN_EMAIL" \
  --password "$LOCAL_ADMIN_PASSWORD" \
  --permanent

aws cognito-idp admin-add-user-to-group \
  --user-pool-id "$COGNITO_USER_POOL_ID" \
  --username "$LOCAL_ADMIN_EMAIL" \
  --group-name admin

# Everything worked: switch the clean-up from above off, or it would delete the finished pool.
trap - EXIT

echo "Cognito: created user pool $COGNITO_USER_POOL_ID with admin $LOCAL_ADMIN_EMAIL"
