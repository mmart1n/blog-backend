# 0003: Local AWS emulation with Floci

Status: accepted

## Context
The backend uses Cognito, S3, SNS and SQS, DynamoDB, SES and Lambda. Everything runs locally for now, and CLAUDE.md requires the same containers and env var names locally and in prod, with only endpoints and secrets differing. We need one local emulator, with no account, no token and no cost. The M1 spike (`spikes/floci/`) checked whether Floci can do that.

## Decision
Use **Floci** (`floci/floci`, pinned to `2.7.0`, never `latest`) as the local AWS emulator, on port 4566. Use **Mailpit** (`axllent/mailpit`, pinned) as the local mail sink, reached through Floci's SES SMTP relay.

AWS region is **`eu-central-1`**, set through `AWS_REGION` and read via `libs/config`, never hardcoded. Only resources AWS forces into `us-east-1` (CloudFront certificates in ACM, Cognito custom domains) use that region.

OpenSearch, Redis and PostgreSQL stay as their real images, even though Floci offers emulations of them.

## Spike results
23 of 23 checks passed against Floci 2.7.0 (Docker Desktop, Floci and Mailpit in compose).

| Service | Verified |
|---|---|
| Cognito | User pool and app client with 365-day refresh validity; sign up, unconfirmed user rejected, admin confirm; `USER_PASSWORD_AUTH` login returns id, access and refresh tokens; `cognito:groups` claim for the `admin` role; id token verified against the pool JWKS; `REFRESH_TOKEN_AUTH`; `GlobalSignOut` revokes the refresh token |
| S3 | Bucket in `eu-central-1`; presigned PUT upload and GET; `ObjectCreated` notification delivered to SQS |
| SNS + SQS | Topic to queue subscription with raw delivery and message attributes; DLQ with `maxReceiveCount` redrive |
| DynamoDB | Table with GSI; conditional put rejects duplicates; `Query` pagination with `LastEvaluatedKey`; TTL |
| SES | SESv2 identity and send; message visible at `/_aws/ses`; relayed over SMTP to Mailpit |
| Lambda | Zip function on `nodejs22.x` created and invoked in a real container; logs reach CloudWatch Logs; SQS event source mapping invokes the function |

## Findings that affect later milestones
- **Cognito issuer follows `FLOCI_HOSTNAME`.** Tokens carry `iss=http://localhost:4566/<poolId>`, or `http://floci:4566/<poolId>` when `FLOCI_HOSTNAME=floci`. The gateway must take the issuer and JWKS URL from config, never hardcode an `amazonaws.com` URL (M5).
- **Not tested: Cognito confirmation-code delivery.** The spike confirms users with `AdminConfirmSignUp`. How the code reaches the user locally (probably SES to Mailpit) is for M5 to verify.
- **Lambda runtime.** Only `nodejs22.x` was tested. The repo targets Node 24, so M8 must check that `nodejs24.x` works, or the Lambdas stay on 22.
- **Lambda needs the Docker socket** (`/var/run/docker.sock`), because Floci starts a container per function. That gives Floci control of the host Docker, so it is acceptable for local development only. The socket stays out of the default compose and CI, and is enabled only where Lambda is exercised (M8, M10, M11).
- **SESv2** was used, not the older SES v1 API.
- State persists while the container runs (a rerun found an existing SES identity), so tests must create unique resources or reset the stack.

## Consequences
- One container covers the AWS services, with no account and no cost. Local dev and Testcontainers-based integration tests can use it.
- Floci is an emulator, not AWS. Auth and IAM are relaxed, so anything security-relevant (Cognito behaviour, S3 policies) is also validated once against the real `dev` AWS environment in M16.
- The image is pinned. Upgrades are deliberate and rerun the spike checks.
- Floci is a young project. If it is abandoned or regresses, the fallback is per-service emulators (for example ElasticMQ for SQS, DynamoDB Local, `cognito-local`) behind the same endpoint env vars, since app code only sees AWS SDK endpoints.

## Alternatives considered
- **LocalStack Community:** its project says the community edition moved to account tokens and froze security updates in March 2026 (as quoted by Floci, not independently checked here).
- **Real AWS for everything in development:** costs money, needs an account for every contributor, and slows the local loop.
- **Per-service emulators:** more containers and more config to keep in parity, with no single place to look.
