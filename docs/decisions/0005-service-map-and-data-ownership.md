# 0005: Service map and data ownership

Status: accepted

## Context
The project is a portfolio piece. Its purpose is to show each production technology once, in a place where it does real work, with the bare minimum of product features. It costs nothing to run for now: the demo is self-hosted, and AWS is a deploy-ready target that may be paid for later.

The first plan had seven services and three Lambdas. Each deployable unit costs a Dockerfile, config, health checks, Kubernetes manifests, tests and observability wiring, so a unit only earns its place if it shows something the others do not.

## Decision

### Deployable units
| Unit | Responsibility | Store |
|---|---|---|
| `gateway` | Single REST entry, Cognito auth and sessions, CSRF, rate limiting, routing, Swagger | Redis (sessions, rate limits, cache) |
| `users` | Profiles, `locale`, batch name lookup, account deletion | PostgreSQL (own database) |
| `blog` | Posts, slugs, SEO block, comments, cover image presign, search queries, translations | PostgreSQL (own database), DynamoDB (translations), OpenSearch (read) |
| `notifications` | WebSocket push of comment events | Redis pub/sub |
| `worker` | SQS consumers (search indexing, email, Cognito user deletion) and scheduled jobs | OpenSearch (write) |
| `lambda-image-processor` | S3 upload to WebP variants | S3 |

Each technology in the showcase maps to one place: gRPC (gateway to users and blog, blog to users), SNS + SQS with DLQs and an outbox (blog and users publish, worker and notifications consume), a worker service, a scheduled job, Lambda (image processing), PostgreSQL with Prisma migrations, DynamoDB (translation cache), Redis (sessions, rate limits, pub/sub, locks), OpenSearch, WebSockets, SES. Kafka is not used: SNS + SQS covers queues. OpenSearch stands in for Elasticsearch, and Redis is what ElastiCache runs in AWS.

### Communication
- Browser to gateway: REST. The FE and API share one origin: the reverse proxy serves the Angular app at `/` and forwards `/api/*` to the gateway unchanged. The gateway serves the public API under `/api/v1`, and orchestrator probes (`/health/live`, `/health/ready`) outside it. No CORS is needed in normal use. The gateway keeps a CORS allowlist read from config, empty by default. To run Angular locally against a deployed backend, use the Angular dev-server proxy, which keeps requests same-origin.
- Gateway to `users` and `blog`: gRPC. The gateway forwards the user's Cognito access token in gRPC metadata, and each service verifies it against the pool's JWKS before re-checking roles and ownership.
- `blog` to `users`: one gRPC batch call per page of comments to get author names, with a timeout, retry, circuit breaker and short Redis cache. If `users` is unavailable, comments still load, with the author shown as unknown.
- Async: events go through a transactional outbox to SNS, then SQS. Every event uses one envelope, `{id, type, version, occurredAt, correlationId, data}`. Consumers ignore unknown fields and drop duplicates by `id`.
- `notifications` consumes comment events from its own SQS queue and fans them out to all its replicas over Redis pub/sub.

### Identity and data rules
- IDs are UUIDv7 in every service.
- A post's slug is generated from its title and can be changed by the admin. Old slugs are kept. A request for an old slug gets the current one back, and the SSR server answers with a 301 to a relative path.
- Posts are HTML written in a rich-text editor and sanitized on write (ADR 0006). Comments are plain text.
- Comments: an author can edit and delete their own, and the admin can delete any. Responses carry `editedAt`. Edits publish `comment.updated`. Creates and edits pass a moderation check (`ModerationProvider`, first implementation a normalized EN and BG word list) and are rejected with `422 COMMENT_INAPPROPRIATE`. Commenting needs a confirmed email.
- Translations: anyone can read a cached translation. Only logged-in users can trigger a new one, rate-limited, with a maximum text length. The target language must be in the provider's supported list. The DynamoDB key is `pk = post#<id> | comment#<id>`, `sk = <lang>#<sourceHash>`, with a TTL. An edit changes the hash, so the next request retranslates, and stale entries expire.
- `locale` (`en` or `bg`) is stored on the profile at sign-up from the UI language and can be changed with `PATCH /api/v1/users/me`. Request-time messages use `Accept-Language` (anything else falls back to `en`). Emails sent later by the worker use the stored locale, because queued events carry no request headers.

### Account flows
- Change password: `POST /api/v1/auth/password/change` calls Cognito `ChangePassword` and signs out the user's other sessions.
- Forgot and reset password: `POST /api/v1/auth/password/forgot` and `/reset` call `ForgotPassword` and `ConfirmForgotPassword`. Both are anonymous and rate-limited, and they answer the same way whether or not the email exists (`PreventUserExistenceErrors`).
- Log out everywhere: the session store keeps a set of session ids per user, so all of a user's sessions can be deleted at once.
- Delete account:
  1. The gateway asks for the password again, disables the Cognito user, signs it out globally, deletes all its Redis sessions and clears both cookies.
  2. The gateway calls `users` over gRPC. In one transaction, `users` deletes the profile and writes `user.deleted` to the outbox, with the stored `locale` in the event.
  3. `blog` consumes `user.deleted` and sets `authorId = null` on that user's comments. The API returns `author: null`, shown as "Deleted user".
  4. `worker` consumes `user.deleted`, deletes the Cognito user (idempotent, retried, DLQ) and sends an "account deleted" email in the event's locale.
  5. `notifications` closes the user's open WebSockets.

### Scheduled jobs
Jobs run inside `worker` on a cron schedule (library chosen in M11, `croner` proposed). Each run takes a Redis lock (`SET NX PX`), so a job runs once even with several worker replicas. Each job is a plain function that can also be run by hand with `npm run job:<name>`.
- Purge accounts left unconfirmed for more than 7 days (Cognito and `users`).
- Purge published outbox rows older than 7 days.
- Optional: a daily admin digest email.

Orphaned S3 uploads and old translations are not jobs: an S3 lifecycle rule and DynamoDB TTL handle them.

### Hosting
Where the demo runs is decided at the start of M14. Until then, the public base URL (used for canonical URLs, `ogImage`, email links and the WebSocket `Origin` allowlist) is an env var. AWS remains the deploy-ready target, with no spend for now.

## Consequences
- Five services and one Lambda instead of seven services and three Lambdas, with the same technologies shown.
- Comments move from DynamoDB to PostgreSQL in `blog`. DynamoDB keeps the translation cache, which is a key-value lookup with TTL.
- Because `users` is separate, deleting an account cannot cascade to comments with a foreign key. `blog` anonymizes them from the `user.deleted` event instead.
- `blog` depends on `users` at read time for author names. The circuit breaker and fallback keep comments readable when `users` is down.
- Users and gRPC (previously M7) move before posts, so the first feature service already uses gRPC.

## Alternatives considered
- **The original seven services and three Lambdas:** more units to build and run with no extra technology shown.
- **Users folded into `blog`:** a foreign-key cascade instead of an event, and one fewer service. Rejected by the owner in favour of a clear user boundary.
- **Comments in DynamoDB:** comments are relational, and a DynamoDB write would need a separate outbox mechanism (Streams or `TransactWriteItems`).
- **Copying author names onto comments:** no read-time call, but copies to update on every rename.
- **Kubernetes CronJob or EventBridge Scheduler for jobs:** a CronJob does not run in compose, and EventBridge in Floci is untested. Either can replace the in-worker scheduler later, because jobs are plain functions.
