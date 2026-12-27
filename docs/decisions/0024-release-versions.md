# 0024: Release versions and tags

Status: accepted

## Context
A merge from `development` into `main` is a release (ADR 0004). Until M4, nothing marked which commit was released, so "what changed since M3?" meant searching the history for the right merge commit. The versions in `package.json` don't help: they are the defaults that Nx wrote (`0.0.1`).

## Decision
- **Every release gets a git tag and a GitHub Release,** on the merge commit on `main`, right after the merge. The first one is `v0.4.0`, for M4.
- **The number is `v0.<milestone>.0`:** M5 is `v0.5.0`. Any other release before the next milestone, for example a hotfix, raises the last number: `v0.5.1`. `v1.0.0` is the first version that is really online.
- **The release notes are short and written for a visitor of the repo:** what is new and what to know, with a link to the release PR for the details.
- **The versions in `package.json` stay as they are.** All packages are private, so nobody installs them, and nothing reads these numbers. The commit answers the question "which code is running?".
- **The API has its own version,** the `v1` in `/api/v1`. It changes only when we break the API for the frontend, whatever the release number is.

## Consequences
- Any release can be checked out by name, and two releases can be compared (`git diff v0.4.0 v0.5.0`).
- One manual step per release: `gh release create`.
- The number says which milestone a release belongs to, not whether it breaks something. That is fine while nobody depends on these numbers.
- The releases before M4 have no tag. Their merge commits are in the history.
- Images and Sentry reports don't carry a version yet. M16 decides that, together with the upload of the source maps (ADR 0021).

## Alternatives considered
- **`semantic-release` or `release-please`:** they choose the number and write the notes from the Conventional Commits. Worth it with frequent releases. We have about one per milestone, so the setup would cost more than it saves.
- **`nx release`:** made for monorepos that publish their packages. We publish none.
- **A version for each service:** useful when services are released one by one. Ours are released together, from one merge.
- **Dates as versions** (`2026.12.27`): simple, but they don't show the milestone.
