# 0007: Hotfix flow and release PR sources

Status: accepted. Changes parts of ADR 0002 (merge methods on `development`) and ADR 0004 (required checks on `main`).

## Context
Until now every branch started from `development`, and `main` only received release PRs from `development` (ADR 0002, ADR 0004). Nothing enforced that: any branch could open a PR into `main`. There was also no way to fix production without first releasing everything waiting in `development`.

GitHub rulesets can require pull requests and status checks, but they cannot restrict which branch a pull request comes from.

## Decision
- Only two kinds of branch may open a PR into `main`:
  - `development`, for release PRs.
  - `hotfix/*`, for urgent production fixes.
- A workflow (`.github/workflows/pr-source.yml`, job `pr-source`) fails any other PR into `main`. It also fails PRs from forks, because a fork can name its own branch `development`. `pr-source` is a required status check in the `main` ruleset.
- Hotfix flow:
  1. Branch `hotfix/<name>` from `main`.
  2. Open a PR into `main` with a Conventional Commit title such as `fix(posts): ...`. It is merged with a merge commit, the only method `main` allows.
  3. Back-merge: open a PR from `main` into `development`, titled for example `chore(release): back-merge main into development`, and merge it with a merge commit.
- The `development` ruleset now allows merge commits as well as squash merges. Feature PRs are still squash-merged. Merge commits on `development` are only for back-merges from `main`.

## Consequences
- A hotfix exists in `development` before the next release PR. Without the back-merge, the next release PR would conflict with the fix or silently undo it.
- The back-merge uses a merge commit for the same reason release PRs do (ADR 0004): squashing it would put a copy of the fix on `development` that `main` does not recognise, and the next release would show it again.
- Squashing feature PRs on `development` becomes a discipline rule rather than a ruleset setting.
- As with the other checks, the owner's bypass can skip `pr-source`. It prevents mistakes rather than acting as a hard lock.

## Settings to apply on GitHub (cannot be done from the repo)
1. Settings > Rules > Rulesets > `main`: after `pr-source` has run once, add it to the required status checks.
2. Settings > Rules > Rulesets > `development`: allow "Merge commit" in addition to "Squash".

## Alternatives considered
- **Copying each hotfix into `development` with a separate `fix/*` PR (cherry-pick):** no ruleset change, but the same fix becomes two commits, and the copy is easy to forget.
- **No hotfix branches, always release from `development`:** a production fix would have to wait for, and ship with, everything else in `development`.
