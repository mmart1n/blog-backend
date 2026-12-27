# @blog/integration-test-helpers

Helpers that integration tests share: they start real services (Redis now; Postgres and OpenSearch in later milestones) in Docker with [Testcontainers](https://testcontainers.com/), and stop, restart or break them on purpose.

The tests themselves are not here. An integration test lives beside the code it tests (`*.integration.spec.ts`, for example `libs/redis/src/lib/redis-client.integration.spec.ts`) and imports its helpers from this lib. That way `nx affected` runs only the integration tests of the projects a change touches.

Only test files import this lib, so it never reaches a service image, and it may depend on Testcontainers, which is a whole Docker client. Three rules keep it that way:

- **Production code cannot use it by accident.** It is tagged `type:testing`. If a non-test file in an app or lib imported it, `@nx/dependency-checks` would ask for `@blog/integration-test-helpers` in that project's `dependencies`, and a reviewer sees that in the diff.
- **Only helpers that need Docker belong here.** A helper that tests one lib and imports nothing from outside, such as `captureLogger`, stays in that lib's own `testing` entry point (`@blog/observability/testing`).
- **It never imports our own libs** (`@blog/redis`, ...). Their integration tests import this lib, so the other direction would be a circular dependency. The helpers only manage containers; creating a Redis client stays in the test, with `createRedisClient`.
